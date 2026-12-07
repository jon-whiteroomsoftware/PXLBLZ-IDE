// The v1 Controller backend: reaches a Pixelblaze through a Chrome extension
// relay (H3, issue #195). It is the productionized H1 spike, behind the H2 seam.
//
// Architecture: this provider owns a PixelblazeConnection whose socket is a
// RelayWebSocket — so every byte of the documented JSON/binary protocol is the
// same code that drives the Node harness; only the transport differs. The
// extension packaging (manifest, service worker, content script) lives entirely
// on the far side of the RelayTransport seam and is never imported here.
//
// What this module adds over the raw connection: the extension-present handshake,
// the ControllerStatus state machine the nav/panel subscribe to, and a bounded
// reconnect when the socket drops unexpectedly (MV3 can evict the service worker).
//
// Pure TypeScript, zero React. The transport is injected; tests drive a fake
// relay that emulates a device end-to-end. main.tsx builds the window-backed one.

import {
  ControllerPermissionDeniedError,
  type ControllerProvider,
  type ControllerSaveOptions,
  type ControllerSaveResult,
  type ControllerCapabilities,
  type ControllerHelperAvailability,
  type ControllerStatus,
  type ControllerTarget,
  type ControllerConfig,
  type ControllerTelemetry,
  type DiscoveredController,
  type ProgramListEntry,
} from './ControllerProvider'
import { PixelblazeConnection } from './PixelblazeConnection'
import { encodeMapData, decodeMapData } from './mapPush'
import {
  recoverSavedProgram,
  type RecoveredSavedProgram,
} from './controllerSavedProgramRead'
import {
  RelayWebSocket,
  RELAY_SOURCE,
  base64ToBytes,
  type RelayTransport,
  type WifiStatusWire,
} from './RelayWebSocket'
import { canonicalControllerDeviceId } from './controllerIdentity'
import { ControllerHelperConflictError } from './controllerHelper'

// Helpers answer a page broadcast without a request ID. The startup detector,
// discovery and per-IP providers must share a single broadcast at a time.
const helperProbes = new WeakMap<RelayTransport, Promise<ControllerHelperAvailability>>()
let nextCompileId = 0

interface CompilerSession {
  connId: string
  firmwareVersion?: string
  revision: number
}

/** Reverse a colon/dash/plain MAC string into the byte order used by Pixelblaze
 *  cloud ids. Returns null for malformed input. */
export function reverseMacBytes(mac: string): string | null {
  const compact = mac.replace(/[:-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{12}$/.test(compact)) return null
  return compact.match(/../g)!.reverse().join('')
}

/** Build the stable Pixelblaze cloud-discovery id from websocket boardType plus
 *  `/wifistatus` MAC. Returns null until both pieces are present and valid. */
export function pixelblazeDeviceIdFromBoardAndMac(
  boardType: string | undefined,
  mac: string | undefined,
): string | null {
  if (!boardType || !mac) return null
  const reversed = reverseMacBytes(mac)
  return reversed ? `pixelblaze_${boardType}_${reversed}` : null
}

export interface ExtensionControllerProviderOptions {
  transport: RelayTransport
  /** Window to collect all Helper replies. Default 500ms. */
  detectTimeoutMs?: number
  /** Keepalive ping interval for the live connection. Also the watchdog's check
   *  cadence (it evaluates staleness on each tick), so it bounds how fast a drop
   *  is noticed. Default 1000ms — well under the MV3 ~30s idle window, and fast
   *  enough that idle detection lands within a few seconds. */
  pingIntervalMs?: number
  /** Per-request reply timeout passed to the connection. Default 5000ms. */
  requestTimeoutMs?: number
  /** How long a (re)connect waits for the socket to open before failing the
   *  attempt and tearing down the half-open socket. Default 3000ms. Bounds the
   *  reconnect loop so it can't stall forever on one hung attempt (an unreachable
   *  host's socket can hang indefinitely). Generous enough to absorb the relay seam
   *  + per-IP permission gate (#229) so a real open isn't aborted prematurely. */
  connectTimeoutMs?: number
  /** Liveness watchdog window passed to the connection: declare the Controller
   *  gone after this much inbound silence (no reply/ack/fps), even with no socket
   *  close. Default 4000ms — the device streams fps several times a second, so a
   *  few seconds of silence unambiguously means it is gone; a transient blip just
   *  triggers a cheap auto-reconnect. */
  livenessTimeoutMs?: number
  /** Reconnect attempts after an unexpected drop before giving up. Default
   *  `Infinity` — a powered-off Controller is expected to return, so we keep
   *  probing (status stays `connecting`) until it does or the user disconnects.
   *  Set a finite value to cap it. */
  maxReconnectAttempts?: number
  /** Delay between reconnect attempts. Default 1000ms. Kept modest so we don't
   *  hammer a rebooting Controller; recovery still feels prompt because the device
   *  answers a probe soon after it is back. */
  reconnectDelayMs?: number
  /** How long a compile round-trip waits for the helper's result before failing.
   *  The helper fetches + gunzips the ~1.2MB device web UI and evals the ~170k-char
   *  compiler, so this is generous. Default 20000ms. */
  compileTimeoutMs?: number
  /** How long a map read-back round-trip waits for the helper's reply before
   *  resolving null. A plain HTTP GET of `/pixelmap.dat`, so much cheaper than
   *  compile. Default 5000ms. */
  getMapTimeoutMs?: number
  /** How long a saved-program `/p/{id}` read waits for the helper. */
  getProgramTimeoutMs?: number
  /** How long a discovery round-trip waits for the helper's reply before resolving
   *  `[]`. A single HTTPS GET of the cloud discovery service. Default 5000ms. */
  discoverTimeoutMs?: number
  /** Injectable timers (tests). Default to globals. */
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

export class ExtensionControllerProvider implements ControllerProvider {
  // Push + compile are GO: the H8 spike proved the device's compiler runs in the
  // helper (offscreen-hosted sandboxed iframe) and the bytecode renders live (#200).
  readonly capabilities: ControllerCapabilities = { push: true, compile: true }

  private status: ControllerStatus = { kind: 'no-extension' }
  private readonly listeners = new Set<(status: ControllerStatus) => void>()
  private conn: PixelblazeConnection | null = null
  private target: ControllerTarget | null = null
  private compilerSession: CompilerSession | null = null
  private connectionRequest = 0
  private intentionalClose = false
  // True only while we hold a connection we expect to stay up. Gates the close-
  // driven reconnect so a *failed* open (which also fires a close) doesn't retry.
  private expectConnected = false
  // Set when the helper reports the user declined the per-IP host permission for
  // the address we're connecting to (#229). It resets the provider to the pre-
  // connect idle state (extension-present) rather than an error pill, makes the
  // in-flight connect() reject with a ControllerPermissionDeniedError (so the store
  // can clear the half-created entry and let the next Connect re-prompt), and halts
  // the reconnect loop.
  private permissionBlocked = false
  private knownActiveBytecode: { programId: string; bytecodeBytes: number } | null = null

  private readonly transport: RelayTransport
  private readonly detectTimeoutMs: number
  private readonly pingIntervalMs: number
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly livenessTimeoutMs: number
  private readonly maxReconnectAttempts: number
  private readonly reconnectDelayMs: number
  private readonly compileTimeoutMs: number
  private readonly getMapTimeoutMs: number
  private readonly getProgramTimeoutMs: number
  private readonly discoverTimeoutMs: number
  private mapSeq = 0
  private programSeq = 0
  private discoverSeq = 0
  private identitySeq = 0
  /** Monotonic transport generation. Minted when a websocket opens, before
   * identity recovery, so even a late completion from a dead socket remains
   * distinguishable from the replacement connection that follows it. */
  private connectionGeneration = 0
  private readonly _setTimeout: (fn: () => void, ms: number) => unknown
  private readonly _clearTimeout: (h: unknown) => void

  constructor(options: ExtensionControllerProviderOptions) {
    this.transport = options.transport
    this.detectTimeoutMs = options.detectTimeoutMs ?? 500
    this.pingIntervalMs = options.pingIntervalMs ?? 1000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3000
    this.livenessTimeoutMs = options.livenessTimeoutMs ?? 4000
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? Infinity
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000
    this.compileTimeoutMs = options.compileTimeoutMs ?? 20000
    this.getMapTimeoutMs = options.getMapTimeoutMs ?? 5000
    this.getProgramTimeoutMs = options.getProgramTimeoutMs ?? 5000
    this.discoverTimeoutMs = options.discoverTimeoutMs ?? 5000
    this._setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this._clearTimeout =
      options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))

    // Long-lived watch for per-IP permission feedback (#229). Address-keyed, so it
    // lives here rather than in a per-call subscription. The helper's popup owns the
    // actual grant; we only react to a decline, surfacing it as a clear error and
    // halting reconnect for the address we're targeting.
    this.transport.subscribe((msg) => {
      if (msg.source !== RELAY_SOURCE || msg.dir !== 'from-helper') return
      // Only while we're (re)connecting to this address — a live connection means
      // the IP is already granted, so a stray permission message can't be for it.
      if (
        msg.type === 'permission-needed' &&
        this.target?.address === msg.address &&
        this.status.kind !== 'connected'
      ) {
        this.setStatus({
          kind: 'connecting',
          target: this.target,
          authorizationNeededIp: msg.address,
        })
      }
      if (
        msg.type === 'permission-denied' &&
        this.target?.address === msg.address &&
        this.status.kind !== 'connected'
      ) {
        this.failPermission()
      }
    })
  }

  /** The user declined the helper's per-IP host-permission prompt. Reset to the
   *  pre-connect idle state (a decline is a user choice, not an error to dwell on)
   *  and halt the reconnect loop. We do NOT close the socket here — the helper
   *  always follows a denial with the connId error/close, which rejects the in-
   *  flight openConnection; permissionBlocked turns that rejection into a
   *  ControllerPermissionDeniedError and keeps this idle status from being
   *  overwritten with an error pill. */
  private failPermission(): void {
    this.permissionBlocked = true
    this.intentionalClose = true
    this.expectConnected = false
    this.setStatus({ kind: 'extension-present' })
  }

  // ── helper handshake ──────────────────────────────────────────────────────

  async detectHelper(): Promise<ControllerHelperAvailability> {
    let probe = helperProbes.get(this.transport)
    if (!probe) {
      probe = this.probeHelpers()
      helperProbes.set(this.transport, probe)
      const release = () => { helperProbes.delete(this.transport) }
      void probe.then(release, release)
    }
    const availability = await probe
    if (availability !== 'multiple'
      && (this.status.kind === 'no-extension' || this.status.kind === 'extension-present')) {
      this.setStatus({ kind: availability === 'ready' ? 'extension-present' : 'no-extension' })
    }
    return availability
  }

  private probeHelpers(): Promise<ControllerHelperAvailability> {
    return new Promise((resolve, reject) => {
      let replies = 0
      const unsubscribe = this.transport.subscribe((msg) => {
        if (msg.source === RELAY_SOURCE && msg.dir === 'from-helper' && msg.type === 'detect-ack') {
          replies += 1
        }
      })
      const timer = this._setTimeout(() => {
        unsubscribe()
        resolve(replies === 0 ? 'absent' : replies === 1 ? 'ready' : 'multiple')
      }, this.detectTimeoutMs)
      try {
        this.transport.post({ source: RELAY_SOURCE, dir: 'to-helper', type: 'detect' })
      } catch (error) {
        unsubscribe()
        this._clearTimeout(timer)
        reject(error)
      }
    })
  }

  private async requireSingleHelper(): Promise<void> {
    const availability = await this.detectHelper()
    if (availability === 'multiple') throw new ControllerHelperConflictError()
    if (availability === 'absent') throw new Error('No Controller helper is installed')
  }

  /** Discover Controllers via the cloud service (H14, #206). Like compile/get-map
   *  it's a one-off reqId-keyed relay round-trip — but global (no `address`), since
   *  it's a LAN-wide cloud lookup. Only the helper can reach the endpoint (no CORS),
   *  so the page posts `discover` and waits for `discover-result`. Any failure or a
   *  timeout rejects so the UI can distinguish an unreachable discovery path from a
   *  successful empty scan while retaining manual IP entry. The wire records are mapped to DiscoveredController
   *  (`localIp` → `address`). */
  async discover(): Promise<DiscoveredController[]> {
    await this.requireSingleHelper()
    return this.discoverViaRelay()
  }

  private discoverViaRelay(): Promise<DiscoveredController[]> {
    const reqId = `discover-${this.discoverSeq++}`
    return new Promise<DiscoveredController[]>((resolve, reject) => {
      let settled = false
      const finish = (value: DiscoveredController[]) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        resolve(value)
      }
      const fail = (message: string) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        reject(new Error(message))
      }
      const unsubscribe = this.transport.subscribe((msg) => {
        if (
          msg.source === RELAY_SOURCE &&
          msg.dir === 'from-helper' &&
          msg.type === 'discover-result' &&
          msg.reqId === reqId
        ) {
          if (msg.ok && msg.controllers) {
            finish(
              msg.controllers.map((c) => ({
                id: canonicalControllerDeviceId(c.id),
                address: c.localIp,
                name: c.name || undefined,
                version: c.version || undefined,
                boardType: c.boardType || undefined,
              })),
            )
          } else {
            fail(msg.error || 'Controller discovery failed')
          }
        }
      })
      const timer = this._setTimeout(
        () => fail('Controller discovery timed out'),
        this.discoverTimeoutMs,
      )
      this.transport.post({ source: RELAY_SOURCE, dir: 'to-helper', type: 'discover', reqId })
    })
  }

  getStatus(): ControllerStatus {
    return this.status
  }

  subscribe(listener: (status: ControllerStatus) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  // ── connection lifecycle ───────────────────────────────────────────────────

  async connect(target: ControllerTarget): Promise<void> {
    const request = ++this.connectionRequest
    this.knownActiveBytecode = null
    this.intentionalClose = false
    this.permissionBlocked = false
    try {
      await this.requireSingleHelper()
      if (request !== this.connectionRequest) throw new Error('Controller connection attempt was cancelled')
      this.target = target
      await this.openConnection(target)
    } catch (e) {
      // The initial connect is fatal: surface it as an error pill. (A reconnect
      // attempt's failure, by contrast, stays `connecting` — the loop owns that
      // status and only goes `error` when it exhausts its attempts.)
      if (e instanceof ControllerPermissionDeniedError || this.intentionalClose
        || request !== this.connectionRequest) throw e
      this.failConnection(e)
      throw e
    }
  }

  private failConnection(error: unknown): void {
    if (error instanceof ControllerHelperConflictError) {
      this.target = null
      this.setStatus({ kind: 'error', message: error.message, reason: 'multiple-helpers' })
      return
    }
    const message = error instanceof Error ? error.message : 'Connection failed'
    this.setStatus({ kind: 'error', message })
  }

  /** Open (or reopen) the socket. On success arms reconnect; on failure clears the
   *  connection and rethrows, leaving the status untouched. The caller decides what
   *  a failure means: the initial connect renders it as an error pill, the reconnect
   *  loop keeps `connecting` and reschedules. */
  private async openConnection(target: ControllerTarget): Promise<void> {
    this.compilerSession = null
    this.setStatus({ kind: 'connecting', target })
    const compilerSession: CompilerSession = { connId: '', revision: 0 }
    const conn = new PixelblazeConnection({
      host: target.address,
      webSocketFactory: (url) => {
        const relay = new RelayWebSocket(url, this.transport, this.connectTimeoutMs)
        compilerSession.connId = relay.connId
        return relay
      },
      pingIntervalMs: this.pingIntervalMs,
      requestTimeoutMs: this.requestTimeoutMs,
      connectTimeoutMs: 0, // the relay owns permission-aware socket deadlines
      livenessTimeoutMs: this.livenessTimeoutMs,
    })
    conn.on('close', () => this.onSocketClosed())
    conn.on('stale', () => this.onSocketStale())
    this.conn = conn
    try {
      await conn.connect()
    } catch (e) {
      this.conn = null
      this.expectConnected = false
      // A permission decline already reset us to idle (extension-present); surface
      // it as the typed error the store resets on, not the generic socket failure
      // the rejection carries, and leave the idle status in place.
      if (this.permissionBlocked) throw new ControllerPermissionDeniedError(target.address)
      // Leave the status as-is and rethrow — the caller decides whether this is a
      // fatal initial connect (error pill) or a reconnect attempt (stay connecting).
      throw e
    }
    const connectionGeneration = ++this.connectionGeneration
    this.expectConnected = true
    const deviceId = await this.recoverDeviceId(target, conn)
    if (
      this.conn !== conn
      || !conn.isConnected
      || !this.expectConnected
      || connectionGeneration !== this.connectionGeneration
    ) {
      // Identity recovery is slower than opening the websocket. A dead socket's
      // recovery can therefore finish after its replacement has opened—or even
      // after that replacement has published `connected`. Never regress status
      // to the obsolete socket. The original connect() still waits for the
      // current attempt, so store bootstrap cannot mistake `connecting` for live.
      await this.waitForCurrentConnection(target)
      return
    }
    this.compilerSession = compilerSession
    this.setStatus({
      kind: 'connected',
      connectionGeneration,
      controller: {
        id: deviceId ?? target.address,
        address: target.address,
        deviceId,
        ...(target.name ? { name: target.name } : {}),
        ...(target.firmwareVersion ? { firmwareVersion: target.firmwareVersion } : {}),
      },
    })
  }

  /** Settle a superseded open only when the provider's current attempt settles.
   * This preserves connect()'s contract without allowing an obsolete identity
   * recovery to publish status for a replacement socket. */
  private waitForCurrentConnection(target: ControllerTarget): Promise<void> {
    const settled = (status: ControllerStatus): Promise<void> | null => {
      if (
        status.kind === 'connected'
        && status.controller.address === target.address
      ) return Promise.resolve()
      if (this.permissionBlocked) {
        return Promise.reject(new ControllerPermissionDeniedError(target.address))
      }
      if (status.kind === 'error') return Promise.reject(new Error(status.message))
      if (
        this.intentionalClose
        || status.kind === 'extension-present'
        || status.kind === 'no-extension'
      ) return Promise.reject(new Error('Controller connection attempt was cancelled'))
      return null
    }

    const current = settled(this.status)
    if (current) return current

    return new Promise<void>((resolve, reject) => {
      const unsubscribe = this.subscribe((status) => {
        const result = settled(status)
        if (!result) return
        unsubscribe()
        void result.then(resolve, reject)
      })
    })
  }

  /** Fires on every socket close. Only a drop of a connection we expected to
   *  stay up triggers reconnect — a close that follows a failed open (or a
   *  user-driven disconnect) is ignored. */
  private onSocketClosed(): void {
    this.knownActiveBytecode = null
    if (this.intentionalClose || !this.expectConnected || !this.target) return
    this.expectConnected = false
    this.scheduleReconnect(this.maxReconnectAttempts)
  }

  /** Fires when the watchdog declares the Controller silent without a socket
   *  close (silent power-off, evicted MV3 worker). We explicitly tear the dead
   *  socket down — its own `close` is gated out by `expectConnected` — then enter
   *  the same bounded reconnect loop a clean drop would. */
  private onSocketStale(): void {
    this.knownActiveBytecode = null
    if (this.intentionalClose || !this.expectConnected || !this.target) return
    this.expectConnected = false
    this.conn?.close()
    this.conn = null
    this.scheduleReconnect(this.maxReconnectAttempts)
  }

  /** Bounded reconnect loop. Each attempt reopens the socket; on failure it
   *  chains the next attempt itself (not via the close event) until exhausted. */
  private scheduleReconnect(attemptsLeft: number): void {
    // A permission decline (or a user disconnect) halts the loop — retrying the
    // same un-granted IP would only re-prompt and be declined again.
    if (this.intentionalClose) return
    if (attemptsLeft <= 0) {
      this.conn = null
      this.setStatus({ kind: 'error', message: 'Controller connection lost' })
      return
    }
    const target = this.target!
    const request = this.connectionRequest
    const isCurrent = () => !this.intentionalClose && request === this.connectionRequest
    this.setStatus({ kind: 'connecting', target })
    this._setTimeout(() => {
      if (!isCurrent()) return
      void this.requireSingleHelper().then(() => {
        if (isCurrent()) return this.openConnection(target)
      }).catch((error: unknown) => {
        if (!isCurrent()) return
        if (error instanceof ControllerHelperConflictError) this.failConnection(error)
        else this.scheduleReconnect(attemptsLeft - 1)
      })
    }, this.reconnectDelayMs)
  }

  disconnect(): Promise<void> {
    this.connectionRequest += 1
    this.knownActiveBytecode = null
    this.compilerSession = null
    this.intentionalClose = true
    this.expectConnected = false
    this.target = null
    this.conn?.close()
    this.conn = null
    // We had a helper to connect through, so fall back to extension-present.
    this.setStatus({ kind: 'extension-present' })
    return Promise.resolve()
  }

  // ── read / control surface (delegated to the connection) ────────────────────

  async getConfig(): Promise<ControllerConfig> {
    const conn = this.connOrNull()
    if (!conn) throw new Error('Not connected to a Controller')
    const config = await conn.getConfig()
    // Reconnect republishes this target, so only a same-connection config read
    // may advance its device-authoritative name.
    if (this.conn === conn && this.target && config.name !== undefined) {
      this.target = { ...this.target, name: config.name }
    }
    // Reuse the live settings reads that already run before managed delivery.
    // A discovery seed can survive a reconnect and is not a cache witness.
    const session = this.compilerSession
    if (this.conn === conn && session) {
      const version = config.firmwareVersion?.trim() || undefined
      if (session.firmwareVersion !== version) {
        session.firmwareVersion = version
        session.revision += 1
      }
    }
    return config
  }

  getTelemetry(): Promise<ControllerTelemetry> {
    return this.withConn((conn) => Promise.resolve({ fps: conn.fps }))
  }

  checkFirmwareUpdate() {
    return this.withConn((conn) => conn.checkFirmwareUpdate())
  }

  listPrograms(): Promise<ProgramListEntry[]> {
    return this.withConn((conn) => conn.listPrograms())
  }

  readSavedProgram(programId: string): Promise<RecoveredSavedProgram | null> {
    const target = this.target
    if (!target) return Promise.reject(new Error('Not connected to a Controller'))
    const reqId = `get-program-${this.programSeq++}`
    return new Promise<RecoveredSavedProgram | null>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        fn()
      }
      const unsubscribe = this.transport.subscribe((msg) => {
        if (
          msg.source !== RELAY_SOURCE ||
          msg.dir !== 'from-helper' ||
          msg.type !== 'program-data' ||
          msg.reqId !== reqId
        ) return

        if (!msg.ok) {
          finish(() => reject(new Error(msg.error || `Saved program ${programId} could not be read.`)))
          return
        }
        if (msg.programData == null) {
          finish(() => resolve(null))
          return
        }
        const recovery = recoverSavedProgram(programId, base64ToBytes(msg.programData))
        if (!recovery.ok) {
          finish(() => reject(new Error(recovery.error.message)))
          return
        }
        finish(() => resolve(recovery.value))
      })
      const timer = this._setTimeout(
        () => finish(() => reject(new Error(`Saved program ${programId} read timed out.`))),
        this.getProgramTimeoutMs,
      )
      this.transport.post({
        source: RELAY_SOURCE,
        dir: 'to-helper',
        type: 'get-program',
        reqId,
        address: target.address,
        programId,
      })
    })
  }

  getVars(): Promise<Record<string, number>> {
    return this.withConn((conn) => conn.getVars() as Promise<Record<string, number>>)
  }

  setVars(vars: Record<string, number>): Promise<void> {
    return this.fireAndForget((conn) => conn.setVars(vars))
  }

  setRendererPaused(paused: boolean): Promise<void> {
    return this.withConn((conn) => conn.setRendererPaused(paused))
  }

  /** Read the device's installed pixel map (H13, issue #205). The current map is a
   *  plain HTTP GET of `/pixelmap.dat`, which only the helper can do (mixed-content
   *  / CORS) — so, like compile, it's a one-off reqId-keyed relay round-trip, not a
   *  ws call. The helper returns the raw blob as base64; we decode it to the baked
   *  [0,1] coordinate array. A successful response with no blob means the device has
   *  no installed map; helper failures, malformed replies, and timeouts reject so the
   *  observation layer can keep absence distinct from an unavailable read. */
  getPixelMap(): Promise<number[][] | null> {
    return this.getPixelMapData().then((bytes) => decodeMapData(bytes))
  }

  getPixelMapData(): Promise<Uint8Array | null> {
    const target = this.target
    if (!target) return Promise.reject(new Error('Not connected to a Controller'))
    const reqId = `get-map-${this.mapSeq++}`
    return new Promise<Uint8Array | null>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        fn()
      }
      const unsubscribe = this.transport.subscribe((msg) => {
        if (
          msg.source === RELAY_SOURCE &&
          msg.dir === 'from-helper' &&
          msg.type === 'map-data' &&
          msg.reqId === reqId
        ) {
          if (!msg.ok) {
            finish(() => reject(new Error(msg.error || 'Installed map could not be read')))
          } else if (msg.mapData == null) {
            finish(() => resolve(null))
          } else if (typeof msg.mapData !== 'string') {
            finish(() => reject(new Error('Malformed installed map response')))
          } else {
            try {
              const bytes = base64ToBytes(msg.mapData)
              finish(() => resolve(bytes.length === 0 ? null : bytes))
            } catch (error) {
              finish(() => reject(
                error instanceof Error ? error : new Error('Malformed installed map response'),
              ))
            }
          }
        }
      })
      const timer = this._setTimeout(
        () => finish(() => reject(new Error('Installed map read timed out'))),
        this.getMapTimeoutMs,
      )
      this.transport.post({
        source: RELAY_SOURCE,
        dir: 'to-helper',
        type: 'get-map',
        reqId,
        address: target.address,
      })
    })
  }

  private getWifiStatus(address: string): Promise<WifiStatusWire | null> {
    const reqId = `wifi-status-${this.identitySeq++}`
    return new Promise<WifiStatusWire | null>((resolve) => {
      let settled = false
      const finish = (value: WifiStatusWire | null) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        resolve(value)
      }
      const unsubscribe = this.transport.subscribe((msg) => {
        if (
          msg.source === RELAY_SOURCE &&
          msg.dir === 'from-helper' &&
          msg.type === 'wifi-status' &&
          msg.reqId === reqId
        ) {
          finish(msg.ok ? (msg.status ?? null) : null)
        }
      })
      const timer = this._setTimeout(() => finish(null), this.getMapTimeoutMs)
      this.transport.post({
        source: RELAY_SOURCE,
        dir: 'to-helper',
        type: 'get-wifi-status',
        reqId,
        address,
      })
    })
  }

  private async recoverDeviceId(
    target: ControllerTarget,
    conn: PixelblazeConnection,
  ): Promise<string | null> {
    if (target.deviceId) return canonicalControllerDeviceId(target.deviceId)

    try {
      const [config, wifi] = await Promise.all([
        conn.getConfig().catch(() => null),
        this.getWifiStatus(target.address).catch(() => null),
      ])
      const direct = pixelblazeDeviceIdFromBoardAndMac(config?.boardType, wifi?.mac)
      if (direct) return direct
    } catch {
      // Identity is opportunistic; fall through to discovery.
    }

    try {
      // The same connection attempt has already admitted this Helper.
      const discovered = await this.discoverViaRelay()
      return discovered.find((c) => c.address === target.address)?.id ?? null
    } catch {
      return null
    }
  }

  setControls(controls: Record<string, number>, save = false): Promise<void> {
    return this.fireAndForget((conn) => conn.setControls(controls, save))
  }

  setBrightness(value: number, save = false): Promise<void> {
    return this.fireAndForget((conn) => conn.setBrightness(value, save))
  }

  setName(name: string): Promise<void> {
    return this.fireAndForget((conn) => conn.setName(name))
  }

  setPixelCount(value: number, save = true): Promise<void> {
    return this.fireAndForget((conn) => conn.setPixelCount(value, save))
  }

  // ── push surface (H10, issue #202) ──────────────────────────────────────────

  /** Compile pattern source to bytecode helper-side. The device's own compiler can
   *  only be eval'd inside the helper's offscreen-hosted sandboxed iframe (MV3 CSP),
   *  so this is a one-off relay round-trip — post a `compile` request keyed by a
   *  fresh reqId, resolve on the matching `compile-result`. The Helper can reuse
   *  the extracted compiler only with a live socket, recovered identity and
   *  firmware observed on that socket. */
  compile(source: string): Promise<Uint8Array> {
    const target = this.target
    if (!target) return Promise.reject(new Error('Not connected to a Controller'))
    const reqId = `compile-${nextCompileId++}`
    const status = this.status
    const session = status.kind === 'connected' && this.connOrNull() ? this.compilerSession : null
    const compilerScope = session && status.kind === 'connected'
      ? { ...session, deviceId: status.controller.deviceId ?? undefined }
      : undefined
    return new Promise<Uint8Array>((resolve, reject) => {
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        unsubscribe()
        this._clearTimeout(timer)
        fn()
      }
      const fail = (error: string) => finish(() => {
        // In particular, a page timeout can occur before the Helper notices a
        // failure. Do not let a late reply or sibling request re-authorize reuse.
        if (session && session.revision === compilerScope?.revision) session.revision += 1
        reject(new Error(error))
      })
      const unsubscribe = this.transport.subscribe((msg) => {
        if (
          msg.source === RELAY_SOURCE &&
          msg.dir === 'from-helper' &&
          msg.type === 'compile-result' &&
          msg.reqId === reqId
        ) {
          if (msg.ok && msg.bytecode != null) {
            const bytecode = base64ToBytes(msg.bytecode)
            finish(() => resolve(bytecode))
          } else {
            fail(msg.error || 'Compile failed in helper')
          }
        }
      })
      const timer = this._setTimeout(
        () => fail('Compile timed out'),
        this.compileTimeoutMs,
      )
      this.transport.post({
        source: RELAY_SOURCE,
        dir: 'to-helper',
        type: 'compile',
        reqId,
        address: target.address,
        patternSrc: source,
        ...(compilerScope ? { compilerScope } : {}),
      })
    })
  }

  getActiveProgramBytecodeSize(): Promise<number | null> {
    const known = this.knownActiveBytecode
    if (!known) return Promise.resolve(null)
    return this.withConn(async (conn) => {
      const config = await conn.getConfig()
      if (config.activeProgramId === known.programId) return known.bytecodeBytes
      this.knownActiveBytecode = null
      return null
    })
  }

  /** Push compiled bytecode over the live connection (save + run, overwrite-in-
   *  place at `id`). Resolves after the Controller reports the id active. */
  pushBytecode(bytecode: Uint8Array, opts: { id: string; name?: string }): Promise<void> {
    return this.withConn(async (conn) => {
      // Once transmission begins, neither the previous nor incoming footprint is
      // proven resident until activation succeeds. A timeout with the old id still
      // reported may nevertheless have left incoming bytes allocated (#547).
      this.knownActiveBytecode = null
      await conn.pushByteCodeAndWait(bytecode, opts)
      this.knownActiveBytecode = { programId: opts.id, bytecodeBytes: bytecode.length }
    })
  }

  /** Write a saved PBP and wait for the Controller's flash-write completion. */
  saveProgram(pbpBlob: Uint8Array, opts: ControllerSaveOptions): Promise<ControllerSaveResult> {
    return this.withConn((conn) => conn.saveProgramAndWait(opts.id, pbpBlob, opts.onLateConfirmation))
  }

  setActiveProgram(programId: string, opts: { save: boolean }): Promise<void> {
    this.knownActiveBytecode = null
    return this.fireAndForget((conn) => conn.setActiveProgram(programId, opts.save))
  }

  deleteProgram(programId: string): Promise<void> {
    return this.fireAndForget((conn) => conn.deleteProgram(programId))
  }

  /** Encode the baked coordinate array to the firmware mapData blob and write it to
   *  the device's single shared map slot over the live connection (H12, #204).
   *  Fire-and-forget at the protocol level. */
  setPixelMap(points: number[][], opts: { save?: boolean } = {}): Promise<void> {
    const mapData = encodeMapData(points)
    return this.fireAndForget((conn) => conn.putPixelMap(mapData, opts))
  }

  // ── internals ───────────────────────────────────────────────────────────────

  private setStatus(status: ControllerStatus): void {
    this.status = status
    this.listeners.forEach((l) => l(status))
  }

  private connOrNull(): PixelblazeConnection | null {
    return this.conn && this.conn.isConnected ? this.conn : null
  }

  /** Run a read against the live connection, or reject (never throw sync — the
   *  panel store attaches `.catch` without awaiting). */
  private withConn<T>(fn: (conn: PixelblazeConnection) => Promise<T>): Promise<T> {
    const conn = this.connOrNull()
    if (!conn) return Promise.reject(new Error('Not connected to a Controller'))
    try {
      return fn(conn)
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)))
    }
  }

  private fireAndForget(send: (conn: PixelblazeConnection) => void): Promise<void> {
    const conn = this.connOrNull()
    if (!conn) return Promise.reject(new Error('Not connected to a Controller'))
    try {
      send(conn)
      return Promise.resolve()
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)))
    }
  }
}
