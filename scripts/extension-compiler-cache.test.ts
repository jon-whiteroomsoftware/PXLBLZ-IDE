import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { buildCompilerEnv, v3AdapterV3 } from '../src/engine/compilerExtraction'
import { ExtensionControllerProvider } from '../src/engine/ExtensionControllerProvider'
import type { RelayMessage, RelayTransport } from '../src/engine/RelayWebSocket'

const worker = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8')
const source = 'pblz-relay'
const addressA = '192.168.1.2'
const addressB = '192.168.1.3'

function webUI(id: number): string {
  return [
    '<script>',
    'var hardwareVariant="PICO",varWatcherPoller=1;',
    'var x=0;',
    '"ESP8266"===hardwareVariant&&doThing(),otherConst=[1,2],[])',
    'extendedOperators={pow:1,root:2},lastErrorMarkers=[];',
    `window.compile = function() { return ${id} };`,
    '</script>',
  ].join('\n')
}

function gzipped(text: string): Response {
  return new Response(new Uint8Array(gzipSync(text)))
}

interface Scope {
  connId: string
  deviceId?: string
  firmwareVersion?: string
  revision: number
}

interface Reply {
  type: string
  connId?: string
  reqId?: string
  ok?: boolean
  bytecode?: string
  error?: string
}

function signal<Args extends unknown[]>() {
  let listener: (...args: Args) => unknown
  return {
    addListener(fn: (...args: Args) => unknown) { listener = fn },
    emit: (...args: Args) => listener(...args),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => { resolve = finish })
  return { resolve, promise }
}

function helper() {
  const portConnect = signal<[object]>()
  const portMessage = signal<[object]>()
  const portDisconnect = signal<[]>()
  const runtimeMessage = signal<[object, object, () => void]>()
  const downloads = vi.fn(async (url: string, _options?: RequestInit) => gzipped(
    webUI(url.includes(addressB) ? 2 : 1),
  ))
  const sandbox = vi.fn(async ({ compilerEnv, patternSrc }: { compilerEnv: string; patternSrc: string }) => ({
    ok: true,
    bytecode: [compilerEnv === buildCompilerEnv(v3AdapterV3(webUI(1))) ? 1
      : compilerEnv === buildCompilerEnv(v3AdapterV3(webUI(2))) ? 2 : 0, Number(patternSrc)],
  } as { ok: boolean; bytecode?: number[]; error?: string }))
  const permissions = vi.fn(async () => true)
  const popup = vi.fn()
  let reply: (message: Reply) => void
  let next = 0
  const awaiting = new Map<string, (message: Reply) => void>()
  const opened = new Map<string, (message: Reply) => void>()
  const listeners = new Set<(message: RelayMessage) => void>()
  const socketUrls: string[] = []
  const deliver = (message: RelayMessage) => listeners.forEach((listener) => listener(message))
  const transport: RelayTransport = {
    post(message) {
      // The real content script handles detection without opening a Worker port.
      if (message.type === 'detect') {
        queueMicrotask(() => deliver({ source, dir: 'from-helper', type: 'detect-ack' }))
      } else {
        portMessage.emit(message)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  class Socket extends EventTarget {
    static readonly OPEN = 1
    readyState = Socket.OPEN
    constructor(readonly url: string) {
      super()
      socketUrls.push(url)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    send(text: string) {
      if (!JSON.parse(text).getConfig) return
      // The provider learns firmware through the actual settings/sequencer
      // replies, not a discovery seed or test-injected compiler scope.
      for (const reply of [{ brightness: 0.4, ver: '3.70' }, { activeProgram: { activeProgramId: 'fixture' } }]) {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })))
      }
    }
    close() {
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
  }

  runInNewContext(worker, {
    chrome: {
      action: { openPopup: popup },
      permissions: { contains: permissions, onAdded: { addListener() {} } },
      runtime: {
        onConnect: portConnect, onMessage: runtimeMessage,
        getContexts: async () => [{}], sendMessage: sandbox,
      },
    },
    fetch: downloads,
    WebSocket: Socket,
    AbortController, URL, Response, DecompressionStream, btoa, setTimeout, clearTimeout,
  }, { filename: 'extension/background.js' })
  portConnect.emit({
    name: source,
    onMessage: portMessage,
    onDisconnect: portDisconnect,
    postMessage(message: RelayMessage) {
      deliver(message)
      if (message.type === 'compile-result' && message.reqId) {
        const send = awaiting.get(message.reqId)
        awaiting.delete(message.reqId)
        send?.(message)
      } else if (message.type === 'open' && message.connId) {
        const send = opened.get(message.connId)
        opened.delete(message.connId)
        send?.(message)
      } else {
        reply?.(message)
      }
    },
  })
  const post = (fields: object) => portMessage.emit({ source, dir: 'to-helper', ...fields })
  return {
    downloads, sandbox, permissions, popup, transport, socketUrls,
    connect: (connId: string, address = addressA) => new Promise<Reply>((resolve) => {
      opened.set(connId, resolve)
      post({ type: 'connect', connId, url: `ws://${address}:81` })
    }),
    close: (connId: string) => post({ type: 'close', connId }),
    compile: (seq: number, compilerScope?: Scope, address = addressA) => new Promise<Reply>((resolve) => {
      const reqId = `compile-${next++}`
      awaiting.set(reqId, resolve)
      post({ type: 'compile', address, reqId, patternSrc: String(seq), compilerScope })
    }),
    onReply: (callback: (message: Reply) => void) => { reply = callback },
    decline: () => runtimeMessage.emit({ target: 'helper-popup', type: 'grant-outcome' }, {}, () => {}),
  }
}

const a = { connId: 'c-a', deviceId: 'device-a', firmwareVersion: '3.70', revision: 1 }

describe('Helper compiler cache', () => {
  it('reuses one compiler for nine sources through the real provider and port-81 socket', async () => {
    const h = helper()
    const provider = new ExtensionControllerProvider({
      transport: h.transport, detectTimeoutMs: 0, pingIntervalMs: 0, livenessTimeoutMs: 0,
    })
    await provider.connect({ address: addressA, deviceId: 'pixelblaze_pb32_665544332211' })
    try {
      expect(h.socketUrls).toEqual([`ws://${addressA}:81`])
      for (let i = 0; i < 9; i++) {
        expect(await provider.getConfig()).toMatchObject({ firmwareVersion: '3.70' })
        expect(await provider.compile(String(i))).toEqual(new Uint8Array([1, i]))
      }
      expect(h.downloads).toHaveBeenCalledExactlyOnceWith(`http://${addressA}/index.html.gz`, { cache: 'no-store' })
      expect(h.sandbox).toHaveBeenCalledTimes(9)
    } finally {
      await provider.disconnect()
    }
  })

  it('downloads once for nine distinct compiles on one Controller and compiles each source', async () => {
    const h = helper()
    await h.connect(a.connId)
    for (let i = 0; i < 9; i++) {
      expect(await h.compile(i, a)).toMatchObject({
        type: 'compile-result', reqId: `compile-${i}`, ok: true, bytecode: btoa(String.fromCharCode(1, i)),
      })
    }
    expect(h.downloads).toHaveBeenCalledExactlyOnceWith(`http://${addressA}/index.html.gz`, { cache: 'no-store' })
    expect(h.sandbox).toHaveBeenCalledTimes(9)
  })

  it('separates live sockets and versions and discards the entry when a socket or worker is replaced', async () => {
    const h = helper()
    const b = { ...a, connId: 'c-b', deviceId: 'device-b' }
    await h.connect(a.connId)
    await h.connect(b.connId, addressB)
    expect(await h.compile(0, a)).toMatchObject({ ok: true, bytecode: 'AQA=' })
    expect(await h.compile(0, b, addressB)).toMatchObject({ ok: true, bytecode: 'AgA=' })
    await h.compile(0, a)
    expect(h.downloads).toHaveBeenCalledTimes(2)

    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(0, { ...a, firmwareVersion: '3.71', revision: 2 })).toMatchObject({ bytecode: 'AgA=' })
    expect(await h.compile(0, { ...a, revision: 3 })).toMatchObject({ bytecode: 'AQA=' })
    h.close(a.connId)
    const replacement = { ...b, connId: 'c-next' }
    await h.connect(replacement.connId)
    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(0, replacement)).toMatchObject({ bytecode: 'AgA=' })
    expect(h.downloads).toHaveBeenCalledTimes(5)

    const restarted = helper()
    await restarted.connect(replacement.connId)
    expect(await restarted.compile(0, replacement)).toMatchObject({ bytecode: 'AQA=' })
    expect(restarted.downloads).toHaveBeenCalledTimes(1)
  })

  it('does not cache an unknown identity, unknown firmware, stale socket, or host mismatch', async () => {
    const h = helper()
    await h.connect(a.connId)
    for (const scope of [undefined, { ...a, deviceId: undefined }, { ...a, firmwareVersion: undefined },
      { ...a, connId: 'unbound' }]) {
      expect(await h.compile(0, scope)).toMatchObject({ bytecode: 'AQA=' })
      expect(await h.compile(0, scope)).toMatchObject({ bytecode: 'AQA=' })
    }
    expect(await h.compile(0, a, addressB)).toMatchObject({ bytecode: 'AgA=' })
    expect(await h.compile(0, a, addressB)).toMatchObject({ bytecode: 'AgA=' })
    expect(h.downloads).toHaveBeenCalledTimes(10)
  })

  it('matches normalized hostnames and the HTTP default port independently of WS :81', async () => {
    const h = helper()
    await h.connect(a.connId, 'controller.local')
    expect(await h.compile(0, a, 'CONTROLLER.LOCAL:80')).toMatchObject({ bytecode: 'AQA=' })
    expect(await h.compile(1, a, 'controller.local')).toMatchObject({ bytecode: 'AQE=' })
    expect(h.downloads).toHaveBeenCalledTimes(1)
  })

  it.each([
    addressB,
    `${addressA}:81`,
    `${addressA}:8080`,
    `ftp://${addressA}`,
    `user@${addressA}`,
    `${addressA}/path`,
    `${addressA}#fragment`,
    `${addressA}\n`,
  ])('does not read from or replace the warm socket cache for %j', async (address) => {
    const h = helper()
    await h.connect(a.connId)
    expect(await h.compile(0, a)).toMatchObject({ bytecode: 'AQA=' })
    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(1, a, address)).toMatchObject({ bytecode: 'AgE=' })
    expect(await h.compile(2, a)).toMatchObject({ bytecode: 'AQI=' })
    expect(h.downloads).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['a different identity', { ...a, deviceId: 'device-b' }],
    ['a different firmware version', { ...a, firmwareVersion: '3.71' }],
    ['unknown firmware', { ...a, firmwareVersion: undefined }],
    ['an invalidation revision', { ...a, revision: 2 }],
  ] as const)('never uses old compiler bytes after %s on the same socket', async (_case, scope) => {
    const h = helper()
    await h.connect(a.connId)
    expect(await h.compile(0, a)).toMatchObject({ bytecode: 'AQA=' })
    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(0, scope)).toMatchObject({ bytecode: 'AgA=' })
    expect(h.downloads).toHaveBeenCalledTimes(2)
  })

  it('checks permissions before reusing warm state', async () => {
    const h = helper()
    await h.connect(a.connId)
    await h.compile(0, a)
    h.permissions.mockResolvedValue(false)
    h.onReply((message) => {
      if (message.type === 'permission-needed') queueMicrotask(() => h.decline())
    })
    expect(await h.compile(0, a)).toMatchObject({ ok: false, error: `access to ${addressA} not authorized` })
    expect(h.popup).toHaveBeenCalledTimes(1)
    expect(h.downloads).toHaveBeenCalledTimes(1)
    expect(h.sandbox).toHaveBeenCalledTimes(1)
    h.permissions.mockResolvedValue(true)
    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(1, a)).toMatchObject({ bytecode: 'AgE=' })
    expect(h.downloads).toHaveBeenCalledTimes(2)
  })

  it('evicts on HTTP, extraction, and warm compile failures without masking the errors', async () => {
    const h = helper()
    await h.connect(a.connId)
    h.downloads.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect(await h.compile(0, a)).toMatchObject({ ok: false, error: 'GET index.html.gz -> 503' })
    h.downloads.mockResolvedValueOnce(gzipped('<html>wrong adapter</html>'))
    expect(await h.compile(0, a)).toMatchObject({ ok: false, error: expect.stringContaining('compiler extraction miss: hardwareVariant') })
    expect(h.sandbox).not.toHaveBeenCalled()
    expect(await h.compile(0, a)).toMatchObject({ ok: true, bytecode: 'AQA=' })
    h.sandbox.mockResolvedValueOnce({ ok: false, error: 'compiler: syntax error' })
    expect(await h.compile(0, a)).toMatchObject({ ok: false, error: 'compiler: syntax error' })
    expect(await h.compile(0, a)).toMatchObject({ ok: true, bytecode: 'AQA=' })
    expect(h.downloads).toHaveBeenCalledTimes(4)
  })

  it('shares an in-flight download and ignores an obsolete compile failure after a version change', async () => {
    const h = helper()
    await h.connect(a.connId)
    const started = deferred<void>()
    const result = deferred<{ ok: false; error: string }>()
    h.sandbox.mockImplementationOnce(() => {
      started.resolve()
      return result.promise
    })
    const obsolete = h.compile(0, a)
    const sibling = h.compile(1, a)
    await started.promise
    expect(await sibling).toMatchObject({ bytecode: 'AQE=' })
    expect(h.downloads).toHaveBeenCalledTimes(1)
    const newVersion = { ...a, firmwareVersion: '3.71', revision: 2 }
    h.downloads.mockResolvedValueOnce(gzipped(webUI(2)))
    expect(await h.compile(0, newVersion)).toMatchObject({ bytecode: 'AgA=' })
    result.resolve({ ok: false, error: 'obsolete error' })
    expect(await obsolete).toMatchObject({ ok: false, error: 'obsolete error' })
    expect(await h.compile(1, newVersion)).toMatchObject({ bytecode: 'AgE=' })
    expect(h.downloads).toHaveBeenCalledTimes(2)
  })
})
