import { create } from 'zustand'
import { trackEntityCreated } from '@/analytics'
import { getControllerProvider } from '@/engine/controllerProviderRegistry'
import { getPersonalContentProvider } from '@/engine/personalContentProvider'
import { newPersonalContentId } from '@/engine/personalContentMetadata'
import { queueControllerProfileWrite } from '@/engine/controllerProfileWriteQueue'
import {
  toInstalledMapSnapshot,
  type InstalledMapSnapshot,
  type LiveInstalledMapState,
} from '@/engine/installedMapObservation'
import { controllerProfileReconciliationSignature } from '@/engine/controllerProfilePassRecipe'
import {
  applyControllerPowerEdit,
  type ControllerPowerEdit,
} from '@/engine/controllerPowerAuthoring'
import {
  controllerProfileCreateSeed,
  findControllerProfileForDevice,
  type ControllerProfileJoinTarget,
} from '@/engine/controllerProfileJoin'
import {
  bindGlobalInputUse,
  unassignedHardwareBrightness,
  availableAnalogPins,
  normalizeControllerInputs,
  withControllerFirmwareUpdateReport,
  withoutWrapperInput,
  type ControllerBindingTarget,
  type ControllerFirmwareUpdateObservation,
  type ControllerInput,
  type ControllerProfile,
  type ControllerWrapperType,
  type GlobalInputUse,
  type GlobalTransform,
  type PatternBinding,
} from '@/engine/controllerProfile'
import { chooseWrapper, type WrapperChoice } from '@/engine/controllerWrapperChoice'
import { useControllerStore } from '@/store/controllerStore'
import { canonicalControllerDeviceId, sameControllerDeviceId } from '@/engine/controllerIdentity'

export type { ControllerProfile }

interface ControllerProfileState {
  profiles: ControllerProfile[]
  profilesLoaded: boolean
  loadProfiles: () => Promise<void>
  createProfile: (seed?: {
    name?: string
    deviceId?: string | null
    deviceName?: string
    ip?: string
    firmwareVersion?: string
    firmwareUpdate?: ControllerFirmwareUpdateObservation
  }) => Promise<ControllerProfile>
  removeProfile: (id: string) => Promise<void>
  ensureProfileForLiveController: (
    target: ControllerProfileJoinTarget & {
      phase: string
      mapDim?: unknown
      installedMap?: LiveInstalledMapState
    },
  ) => Promise<ControllerProfile | null>
  updateProfile: (id: string, changes: Partial<Omit<ControllerProfile, 'id'>>) => Promise<void>
  // Failed profile writes awaiting Retry (#810), one entry per profile, each
  // keeping its operations' patches separate: a later successful write can
  // supersede one failed operation without discarding another, and a failure
  // on one profile never erases another profile's notice. Mirrors the Show
  // editor's failure record (#792) at profile granularity.
  profileSaveFailures: Array<{
    profileId: string
    patches: Array<Partial<Omit<ControllerProfile, 'id'>>>
  }>
  dismissProfileSaveFailure: (profileId: string) => void
  /** Re-applies the profile's rolled-back patches together; a still-failing
   * write re-records the failure, so the notice stays up. */
  retryProfileSaveFailure: (profileId: string) => Promise<void>
  addInput: (profileId: string, pin: number) => Promise<void>
  updateInput: (profileId: string, inputId: string, changes: Partial<ControllerInput>) => Promise<void>
  removeInput: (profileId: string, inputId: string) => Promise<void>
  toggleGlobalTransform: (profileId: string, transformId: string, enabled: boolean) => Promise<void>
  setWrapperEnabled: (profileId: string, type: ControllerWrapperType, enabled: boolean) => Promise<void>
  setWrapperChoice: (profileId: string, use: GlobalInputUse, choice: WrapperChoice) => Promise<void>
  /** Point the profile's single hardware-brightness transform at an input, or
   * disable it with `null`. One transform per profile makes this exclusive. */
  assignHardwareBrightness: (profileId: string, inputId: string | null) => Promise<void>
  /** Point one profile-wide use at an input, or release that use with `null`.
   * One update keeps the profile one to one: the input leaves any other use
   * (Brightness turns off), the use's previous input is released, and a
   * Wrapper turns on. Releasing a Wrapper's input leaves the Wrapper on. */
  bindWrapperInput: (profileId: string, use: GlobalInputUse, inputId: string | null) => Promise<void>
  addPatternBinding: (profileId: string, patternId: string, inputId: string) => Promise<void>
  updatePatternBinding: (
    profileId: string,
    bindingId: string,
    changes: Partial<PatternBinding>,
  ) => Promise<void>
  removePatternBinding: (profileId: string, bindingId: string) => Promise<void>
  /** Apply one pure Controller power-policy operation and persist its resulting
   * profile fields through the ordinary optimistic write path. */
  editPower: (profileId: string, edit: ControllerPowerEdit) => Promise<void>
  refreshLiveMetadata: (profileId: string, options?: { reuseInstalledMap?: boolean }) => Promise<void>
}

export const controllerProfileInitialState = {
  profiles: [] as ControllerProfile[],
  profilesLoaded: false,
  profileSaveFailures: [] as Array<{
    profileId: string
    patches: Array<Partial<Omit<ControllerProfile, 'id'>>>
  }>,
}

const autoCreateSuppressedDeviceIds = new Set<string>()
const autoCreatePendingProfiles = new Map<string, Promise<ControllerProfile>>()

// The last durably persisted state of each profile (#810), mirroring the Show
// editor's durable baseline (#792). Rollback restores these values — never a
// pre-write snapshot, which can contain another failed write's optimistic
// state — and Retry validates against them.
const lastDurableProfiles = new Map<string, ControllerProfile>()

export function __resetControllerProfileAutoCreateGuards(): void {
  autoCreateSuppressedDeviceIds.clear()
  autoCreatePendingProfiles.clear()
}

export function defaultControllerProfile(seed: {
  id?: string
  name?: string
  deviceId?: string | null
  deviceName?: string
  ip?: string
  firmwareVersion?: string
  firmwareUpdate?: ControllerFirmwareUpdateObservation
  now?: number
} = {}): ControllerProfile {
  const name = seed.name ?? seed.deviceName ?? 'Untitled Controller'
  const updatedAt = seed.now ?? Date.now()
  return {
    id: seed.id ?? newPersonalContentId(),
    name,
    ...(seed.deviceId ? { deviceId: canonicalControllerDeviceId(seed.deviceId) } : {}),
    ...(seed.deviceName ? { lastKnownDeviceName: seed.deviceName } : {}),
    ...(seed.ip ? { lastSeenIp: seed.ip } : {}),
    board: {
      kind: 'pixelblaze-v3-standard',
      ...(seed.firmwareVersion ? { firmwareVersion: seed.firmwareVersion } : {}),
      ...(seed.firmwareUpdate ? { firmwareUpdate: seed.firmwareUpdate } : {}),
    },
    inputs: [],
    globalTransforms: [
      unassignedHardwareBrightness('hardware-brightness'),
      {
        id: 'power-cap',
        type: 'power-cap',
        enabled: false,
        mixinId: 'builtin:power-cap',
        mode: 'direct',
        maxDuty: 0.25,
      },
    ],
    patternBindings: [],
    updatedAt,
  }
}

export function profileMatchesLive(
  profile: ControllerProfile,
  live: Record<string, { deviceId?: string | null; phase: string }>,
): boolean {
  if (!profile.deviceId) return false
  return Object.values(live).some((entry) => entry.phase === 'live' && sameControllerDeviceId(entry.deviceId, profile.deviceId))
}

function nextId(prefix: string, existing: Array<{ id: string }>): string {
  let index = existing.length
  let id = `${prefix}${index}`
  const ids = new Set(existing.map((item) => item.id))
  while (ids.has(id)) {
    index += 1
    id = `${prefix}${index}`
  }
  return id
}

function patchProfile(
  profile: ControllerProfile,
  changes: Partial<Omit<ControllerProfile, 'id'>>,
): ControllerProfile {
  return { ...profile, ...changes, updatedAt: changes.updatedAt ?? Date.now() }
}

// Per-key operation ownership (#810): each optimistic write stamps its keys
// with a monotonically increasing operation id. A failed write reverts only
// the keys it still owns — a later queued edit that overwrote a key (even
// with a value equal to the durable one) keeps its newer optimistic state.
// Value equality cannot prove provenance; ownership can.
let profileWriteSeq = 0
const profileKeyWriters = new Map<string, Map<string, number>>()

// Bumped whenever a durable profile mutation settles (#810). A loadProfiles
// snapshot requested before the latest settlement is stale — installing it
// would replace successfully persisted content with pre-write state — so it
// is discarded; the next refresh reads the current truth.
let profileSettleGeneration = 0
// Live-metadata refresh ordering (#876): each refresh takes a generation when
// it starts, and each config-derived fact (pixel count, device name, firmware)
// is applied only if no refresh that started later has already applied that
// same fact. Overlapping refreshes may all land, in start order; an older read
// can never put an older fact back over a newer one, and a read that failed or
// came back without a fact supersedes nothing for that fact.
type LiveMetadataFact = 'pixelCount' | 'name' | 'firmware'
let liveMetadataRefreshGeneration = 0
const liveMetadataAppliedGeneration = new Map<string, Partial<Record<LiveMetadataFact, number>>>()
// Write ownership of the profile name (#876): the op of the last write that
// touched `name` per profile, and the ops of the name writes metadata
// refreshes made that have durably settled. A refresh may replace the name
// only if the last name write since it started was a settled refresh write —
// ownership, not value equality, decides; an in-flight or rolled-back refresh
// write authorizes nothing.
const profileNameWriteOp = new Map<string, number>()
const liveMetadataNameWriteOps = new Map<string, Set<number>>()

/** Test seam: forget live-metadata refresh ordering between tests. */
export function __resetLiveMetadataRefreshOrdering(): void {
  liveMetadataRefreshGeneration = 0
  liveMetadataAppliedGeneration.clear()
  liveMetadataNameWriteOps.clear()
  profileNameWriteOp.clear()
}

function liveMetadataFactIsCurrent(profileId: string, fact: LiveMetadataFact, generation: number): boolean {
  return (liveMetadataAppliedGeneration.get(profileId)?.[fact] ?? 0) <= generation
}

function markLiveMetadataFactApplied(profileId: string, fact: LiveMetadataFact, generation: number): void {
  const applied = liveMetadataAppliedGeneration.get(profileId) ?? {}
  applied[fact] = Math.max(applied[fact] ?? 0, generation)
  liveMetadataAppliedGeneration.set(profileId, applied)
}

function keyWritersFor(profileId: string): Map<string, number> {
  let writers = profileKeyWriters.get(profileId)
  if (!writers) {
    writers = new Map()
    profileKeyWriters.set(profileId, writers)
  }
  return writers
}

function revertOwnedKeys(
  current: ControllerProfile,
  durable: ControllerProfile,
  patch: Partial<Omit<ControllerProfile, 'id'>>,
  writers: Map<string, number>,
  op: number,
): ControllerProfile {
  let reverted: ControllerProfile = current
  for (const key of Object.keys(patch) as Array<keyof Omit<ControllerProfile, 'id'>>) {
    if (writers.get(key) === op) {
      reverted = { ...reverted, [key]: durable[key] }
      writers.delete(key)
    }
  }
  return reverted
}

function sameInstalledMapSnapshot(
  left: InstalledMapSnapshot | undefined,
  right: InstalledMapSnapshot | undefined,
): boolean {
  if (!left || !right || left.status !== right.status) return left === right
  if (left.status === 'absent' && right.status === 'absent') {
    return left.observedAt === right.observedAt
  }
  if (left.status === 'present' && right.status === 'present') {
    return left.fingerprint === right.fingerprint
      && left.dimension === right.dimension
      && left.pointCount === right.pointCount
      && left.observedAt === right.observedAt
  }
  return false
}

async function persistPatch(id: string, changes: Partial<Omit<ControllerProfile, 'id'>>): Promise<void> {
  await queueControllerProfileWrite(id, () =>
    getPersonalContentProvider().updateControllerProfile(id, changes),
  )
}

export const useControllerProfileStore = create<ControllerProfileState>()((set, get) => ({
  ...controllerProfileInitialState,

  loadProfiles: async () => {
    const generationAtRequest = profileSettleGeneration
    const profiles = await getPersonalContentProvider().listControllerProfiles()
    if (profileSettleGeneration !== generationAtRequest) return
    const normalized = profiles.map((profile) => {
      const inputs = normalizeControllerInputs(profile.inputs)
      return inputs === profile.inputs ? profile : { ...profile, inputs }
    })
    lastDurableProfiles.clear()
    // Ownership is NOT cleared here: a pending write keeps its claim across a
    // concurrent reload, so its settlement can still revert or re-assert its
    // own keys against the freshly installed durable snapshot.
    for (const profile of normalized) lastDurableProfiles.set(profile.id, profile)
    set({
      profiles: normalized
        .sort((a, b) => b.updatedAt - a.updatedAt),
      profilesLoaded: true,
    })
  },

  createProfile: async (seed = {}) => {
    const profile = defaultControllerProfile(seed)
    await getPersonalContentProvider().createControllerProfile(profile)
    profileSettleGeneration += 1
    lastDurableProfiles.set(profile.id, profile)
    trackEntityCreated('controller_profile', { has_device_id: Boolean(profile.deviceId) })
    set((s) => ({ profiles: [profile, ...s.profiles], profilesLoaded: true }))
    return profile
  },

  removeProfile: async (id) => {
    const profile = get().profiles.find((item) => item.id === id)
    if (profile?.deviceId) autoCreateSuppressedDeviceIds.add(canonicalControllerDeviceId(profile.deviceId))
    await getPersonalContentProvider().deleteControllerProfile(id)
    profileSettleGeneration += 1
    lastDurableProfiles.delete(id)
    profileKeyWriters.delete(id)
    set((s) => ({ profiles: s.profiles.filter((profile) => profile.id !== id) }))
  },

  ensureProfileForLiveController: async (target) => {
    if (target.phase !== 'live' || !target.deviceId) return null
    const deviceId = canonicalControllerDeviceId(target.deviceId)
    target = { ...target, deviceId }
    if (autoCreateSuppressedDeviceIds.has(deviceId)) return null

    const selected = findControllerProfileForDevice(get().profiles, target.deviceId)
    if (selected) {
      const matches = get().profiles.filter((profile) => sameControllerDeviceId(profile.deviceId, deviceId))
      for (const existing of matches) {
        const installedMap = target.installedMap
          ? toInstalledMapSnapshot(target.installedMap)
          : undefined
        const firmwareVersion = target.firmwareVersion
        const board = withControllerFirmwareUpdateReport(existing.board, {
          firmwareVersion,
          state: target.firmwareUpdateState,
          checkedAt: target.firmwareUpdateCheckedAt,
          observedFirmwareVersion: target.firmwareUpdateObservedVersion,
        })
        const changes: Partial<Omit<ControllerProfile, 'id'>> = {
          ...(target.nickname && (existing.lastKnownDeviceName !== target.nickname || existing.name !== target.nickname)
            ? { name: target.nickname, lastKnownDeviceName: target.nickname }
            : {}),
          ...(existing.lastSeenIp !== target.ip ? { lastSeenIp: target.ip } : {}),
          ...(board !== existing.board
            ? { board }
            : {}),
          ...(installedMap && !sameInstalledMapSnapshot(existing.lastKnownInstalledMap, installedMap)
            ? {
                lastKnownInstalledMap: installedMap,
                ...(installedMap.status === 'present'
                  ? { lastKnownMapDim: installedMap.dimension }
                  : {}),
              }
            : {}),
        }
        if (Object.keys(changes).length > 0) await get().updateProfile(existing.id, changes)
      }
      return get().profiles.find((profile) => profile.id === selected.id) ?? selected
    }

    const pending = autoCreatePendingProfiles.get(deviceId)
    if (pending) return pending

    const creation = (async () => {
      const baseProfile = defaultControllerProfile(controllerProfileCreateSeed(target))
      const installedMap = target.installedMap
        ? toInstalledMapSnapshot(target.installedMap)
        : undefined
      const profile = {
        ...baseProfile,
        ...(installedMap
          ? {
              lastKnownInstalledMap: installedMap,
              ...(installedMap.status === 'present'
                ? { lastKnownMapDim: installedMap.dimension }
                : {}),
            }
          : {}),
        board: withControllerFirmwareUpdateReport(baseProfile.board, {
          firmwareVersion: target.firmwareVersion,
          state: target.firmwareUpdateState,
          checkedAt: target.firmwareUpdateCheckedAt,
          observedFirmwareVersion: target.firmwareUpdateObservedVersion,
        }),
      }
      await getPersonalContentProvider().createControllerProfile(profile)
      profileSettleGeneration += 1
      lastDurableProfiles.set(profile.id, profile)
      trackEntityCreated('controller_profile', { has_device_id: true })
      set((s) => ({ profiles: [profile, ...s.profiles], profilesLoaded: true }))
      return profile
    })()
    autoCreatePendingProfiles.set(deviceId, creation)
    try {
      return await creation
    } finally {
      if (autoCreatePendingProfiles.get(deviceId) === creation) {
        autoCreatePendingProfiles.delete(deviceId)
      }
    }
  },

  updateProfile: async (id, changes) => {
    const updatedAt = Date.now()
    const patch = { ...changes, updatedAt }
    const previous = get().profiles.find((profile) => profile.id === id)
    const op = ++profileWriteSeq
    if (Object.prototype.hasOwnProperty.call(changes, 'name')) profileNameWriteOp.set(id, op)
    set((s) => ({
      profiles: s.profiles.map((profile) =>
        profile.id === id ? patchProfile(profile, patch) : profile,
      ),
    }))
    // The writer map is resolved at every use, never captured across awaits:
    // profile removal swaps the map out, and a stale capture would let a
    // detached claim revert another write's keys.
    for (const key of Object.keys(patch)) keyWritersFor(id).set(key, op)
    const optimistic = get().profiles.find((profile) => profile.id === id)
    try {
      await persistPatch(id, patch)
    } catch (error) {
      const durable = lastDurableProfiles.get(id) ?? previous
      set((s) => {
        const existing = s.profileSaveFailures.find((failure) => failure.profileId === id)
        return {
          profiles: s.profiles.map((profile) =>
            profile.id === id && durable
              ? revertOwnedKeys(profile, durable, patch, keyWritersFor(id), op)
              : profile,
          ),
          // Each operation's patch is kept separately so supersession and
          // Retry can treat composite patches atomically without coupling
          // independent failed edits to each other.
          profileSaveFailures: [
            ...s.profileSaveFailures.filter((failure) => failure.profileId !== id),
            { profileId: id, patches: [...(existing?.patches ?? []), changes] },
          ],
        }
      })
      throw error
    }
    profileSettleGeneration += 1
    const previousDurable = lastDurableProfiles.get(id) ?? previous ?? optimistic!
    const nextDurable = patchProfile(previousDurable, patch)
    lastDurableProfiles.set(id, nextDurable)
    // Re-assert the keys this operation still owns, then release them: a
    // concurrent loadProfiles can have installed a pre-write durable snapshot
    // while the write was in flight, and ownership proves no newer edit holds
    // these keys.
    const writersAtSettle = keyWritersFor(id)
    set((s) => ({
      profiles: s.profiles.map((profile) => {
        if (profile.id !== id) return profile
        let asserted = profile
        for (const key of Object.keys(patch) as Array<keyof Omit<ControllerProfile, 'id'>>) {
          if (writersAtSettle.get(key) === op && !Object.is(asserted[key], patch[key])) {
            asserted = { ...asserted, [key]: patch[key] }
          }
        }
        return asserted
      }),
    }))
    for (const key of Object.keys(patch)) {
      if (writersAtSettle.get(key) === op) writersAtSettle.delete(key)
    }
    // A successful write supersedes exactly the failed patches it overlaps: a
    // composite patch (an input removal edits inputs AND patternBindings
    // together) dies whole because it cannot be safely replayed piecemeal,
    // while an independent failed edit to other keys stays retryable.
    set((s) => {
      const existing = s.profileSaveFailures.find((failure) => failure.profileId === id)
      if (!existing) return {}
      const remaining = existing.patches.filter(
        (failedPatch) => !Object.keys(failedPatch).some((failedKey) => failedKey in changes),
      )
      if (remaining.length === existing.patches.length) return {}
      return {
        profileSaveFailures: [
          ...s.profileSaveFailures.filter((failure) => failure.profileId !== id),
          ...(remaining.length > 0 ? [{ profileId: id, patches: remaining }] : []),
        ],
      }
    })
    if (previousDurable && controllerProfileReconciliationSignature(previousDurable)
      !== controllerProfileReconciliationSignature(nextDurable)) {
      useControllerStore.getState().scheduleControllerReconciliation(id, true)
    }
  },

  dismissProfileSaveFailure: (profileId) => set((s) => ({
    profileSaveFailures: s.profileSaveFailures.filter((failure) => failure.profileId !== profileId),
  })),

  retryProfileSaveFailure: async (profileId) => {
    const failure = get().profileSaveFailures.find((entry) => entry.profileId === profileId)
    if (!failure) return
    const drop = () => set((s) => ({
      profileSaveFailures: s.profileSaveFailures.filter((entry) => entry.profileId !== profileId),
    }))
    const current = get().profiles.find((profile) => profile.id === profileId)
    const durable = lastDurableProfiles.get(profileId)
    if (!current) {
      drop()
      return
    }
    // Re-apply the failed patches merged in order, but a patch is retried
    // only while EVERY one of its keys still sits at its durable value: a
    // key a newer optimistic edit owns is settled by that edit's own write,
    // and a composite patch (an input removal edits inputs AND
    // patternBindings together) must never be split into a partial write
    // that could persist dangling references.
    const keyAtDurable = (key: string) => {
      const profileKey = key as keyof Omit<ControllerProfile, 'id'>
      return !durable || Object.is(current[profileKey], durable[profileKey])
    }
    const retryable = failure.patches.filter(
      (failedPatch) => Object.keys(failedPatch).every(keyAtDurable),
    )
    const retryChanges = Object.assign({}, ...retryable) as Partial<Omit<ControllerProfile, 'id'>>
    drop()
    if (Object.keys(retryChanges).length === 0) return
    // A still-failing write re-records the failure; the notice stays up.
    await get().updateProfile(profileId, retryChanges).catch(() => {})
  },

  addInput: async (profileId, pin) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile || !availableAnalogPins(profile).includes(pin)) return
    const id = nextId('input', profile.inputs)
    const input: ControllerInput = {
      id,
      pin,
      signal: 'analog',
      smoothing: 0.2,
      fallback: 0.5,
      invert: false,
    }
    await get().updateProfile(profileId, { inputs: [...profile.inputs, input] })
  },

  updateInput: async (profileId, inputId, changes) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    if (changes.pin !== undefined && !availableAnalogPins(profile, inputId).includes(changes.pin)) return
    await get().updateProfile(profileId, {
      inputs: profile.inputs.map((input) =>
        input.id === inputId ? { ...input, ...changes } : input,
      ),
    })
  },

  removeInput: async (profileId, inputId) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    const globalTransforms = profile.globalTransforms.map((transform): GlobalTransform => {
      if (transform.type === 'hardware-brightness' && transform.inputId === inputId) {
        return { ...transform, enabled: false, inputId: '' }
      }
      if ((transform.type === 'slow-mo' || transform.type === 'dreamy') && transform.inputId === inputId) {
        return withoutWrapperInput(transform)
      }
      return transform
    })
    await get().updateProfile(profileId, {
      inputs: profile.inputs.filter((input) => input.id !== inputId),
      patternBindings: profile.patternBindings.filter((binding) => binding.inputId !== inputId),
      ...(globalTransforms.some((transform, i) => transform !== profile.globalTransforms[i]) ? { globalTransforms } : {}),
    })
  },

  toggleGlobalTransform: async (profileId, transformId, enabled) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    await get().updateProfile(profileId, {
      globalTransforms: profile.globalTransforms.map((transform) =>
        transform.id === transformId ? { ...transform, enabled } : transform,
      ) as GlobalTransform[],
    })
  },

  setWrapperEnabled: async (profileId, type, enabled) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId)
    if (!profile) return
    const wrapper = profile.globalTransforms.find(
      (transform): transform is Extract<GlobalTransform, { type: ControllerWrapperType }> => transform.type === type,
    )
    if ((wrapper?.enabled ?? false) === enabled) return
    // Turning a Wrapper off releases its input (B5).
    const globalTransforms: GlobalTransform[] = wrapper
      ? profile.globalTransforms.map((transform) => transform === wrapper
        ? (enabled ? { ...transform, enabled } : { ...withoutWrapperInput(transform), enabled })
        : transform)
      : [...profile.globalTransforms, {
          id: profile.globalTransforms.some((transform) => transform.id === type)
            ? nextId(type, profile.globalTransforms)
            : type,
          type,
          enabled,
        }]
    await get().updateProfile(profileId, { globalTransforms })
  },

  assignHardwareBrightness: async (profileId, inputId) => {
    await get().bindWrapperInput(profileId, 'hardware-brightness', inputId)
  },

  setWrapperChoice: async (profileId, use, choice) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId)
    if (!profile) return
    const next = chooseWrapper(profile, use, choice)
    if (next !== profile) await get().updateProfile(profileId, { globalTransforms: next.globalTransforms })
  },

  bindWrapperInput: async (profileId, use, inputId) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    if (inputId !== null && !profile.inputs.some((input) => input.id === inputId)) return
    await get().updateProfile(profileId, {
      globalTransforms: bindGlobalInputUse(profile.globalTransforms, use, inputId),
    })
  },

  addPatternBinding: async (profileId, patternId, inputId) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    if (!profile.inputs.some((input) => input.id === inputId)) return
    if (!patternId.trim()) return
    const id = nextId('binding', profile.patternBindings)
    const target: ControllerBindingTarget = { kind: 'call-exported-slider', name: 'sliderSpeed' }
    await get().updateProfile(profileId, {
      patternBindings: [
        ...profile.patternBindings,
        {
          id,
          patternId,
          inputId,
          target,
        },
      ],
    })
  },

  updatePatternBinding: async (profileId, bindingId, changes) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    await get().updateProfile(profileId, {
      patternBindings: profile.patternBindings.map((binding) =>
        binding.id === bindingId ? { ...binding, ...changes } : binding,
      ),
    })
  },

  removePatternBinding: async (profileId, bindingId) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) return
    await get().updateProfile(profileId, {
      patternBindings: profile.patternBindings.filter((binding) => binding.id !== bindingId),
    })
  },

  editPower: async (profileId, edit) => {
    const profile = get().profiles.find((candidate) => candidate.id === profileId)
    if (!profile) return
    const edited = applyControllerPowerEdit(profile, edit)
    if (edited === profile) return
    await get().updateProfile(profileId, {
      globalTransforms: edited.globalTransforms,
      ...(edited.electricalProfile ? { electricalProfile: edited.electricalProfile } : {}),
    })
  },

  refreshLiveMetadata: async (profileId, options = {}) => {
    const profile = get().profiles.find((p) => p.id === profileId)
    const live = useControllerStore.getState()
    const active = live.activeIp ? live.controllers[live.activeIp] : undefined
    if (!profile || !active || active.phase !== 'live') return
    if (profile.deviceId && !sameControllerDeviceId(active.deviceId, profile.deviceId)) return
    if (!profile.deviceId && (!profile.lastSeenIp || profile.lastSeenIp !== live.activeIp)) return
    liveMetadataRefreshGeneration += 1
    const generation = liveMetadataRefreshGeneration
    const startWriteOp = profileWriteSeq

    const provider = getControllerProvider()
    const [config] = await Promise.all([
      provider.getConfig().catch(() => null),
      live.refreshInstalledMap(active.ip, { reuseObserved: options.reuseInstalledMap }),
    ])
    // Compare against the profile as it is *now*: profile writes are frequent
    // while a Controller is live (reconciliation, installed-map snapshots, other
    // refreshes), and device facts read moments ago are still true (#876). Only
    // the name is guarded against an intervening rename: a newer profile name
    // that no longer matches what this refresh started from wins outright, and
    // each config-derived fact yields to a later-started refresh that already
    // applied that fact.
    const current = get().profiles.find((candidate) => candidate.id === profileId)
    if (!current) return
    // The name may be replaced only if (a) no write since this refresh started
    // touched it AND the name still reads as it did at start — a rename that
    // was in flight at start and rolled back since must keep its retry — or
    // (b) the last write that touched it was another refresh's own settled
    // name write. Ownership decides which writes count; the value check only
    // ever narrows.
    const lastNameWriteOp = profileNameWriteOp.get(profileId)
    const nameStable = current.name === profile.name
      && current.lastKnownDeviceName === profile.lastKnownDeviceName
    const nameUntouched = (nameStable && (lastNameWriteOp === undefined || lastNameWriteOp <= startWriteOp))
      || (lastNameWriteOp !== undefined
        && (liveMetadataNameWriteOps.get(profileId)?.has(lastNameWriteOp) ?? false))
    const refreshedInstalledMap = useControllerStore.getState().controllers[active.ip]?.installedMap
    const installedMapSnapshot = refreshedInstalledMap
      ? toInstalledMapSnapshot(refreshedInstalledMap)
      : undefined
    // A config-derived fact this refresh carries lands only if no later-started
    // refresh already landed that fact. When config lacks the fact, the live
    // controller entry as it is *now* stands in — but only while it is still
    // the same live session (phase, device, epoch) this refresh started from;
    // after a disconnect or a replacement Controller on the same IP the fact
    // stays unapplied. A stand-in is a cache, not an observation: it fills a
    // fact (firmware only) while no actual device read of that fact has ever
    // landed for this profile, and it never advances the fact's ordering.
    const liveEntry = useControllerStore.getState().controllers[active.ip]
    const liveNow = liveEntry
      && liveEntry.phase === 'live'
      && (liveEntry.deviceId === active.deviceId || sameControllerDeviceId(liveEntry.deviceId, active.deviceId))
      && liveEntry.liveEpoch === active.liveEpoch
      ? liveEntry
      : undefined
    const readFact = <T,>(fact: LiveMetadataFact, value: T | undefined, fallback: T | undefined): T | undefined => {
      if (value === undefined) {
        return liveMetadataAppliedGeneration.get(profileId)?.[fact] === undefined ? fallback : undefined
      }
      if (!liveMetadataFactIsCurrent(profileId, fact, generation)) return undefined
      markLiveMetadataFactApplied(profileId, fact, generation)
      return value
    }
    const pixelCount = readFact(
      'pixelCount',
      typeof config?.pixelCount === 'number' ? config.pixelCount : undefined,
      undefined,
    )
    // The device name has no stand-in: only a name the device actually
    // returned may rename the profile, so a cached nickname can never sit
    // between an actual read and the durable name.
    const liveName = readFact('name', config?.name || undefined, undefined)
    const firmwareVersion = readFact('firmware', config?.firmwareVersion || undefined, liveNow?.firmwareVersion)
    const board = firmwareVersion
      ? withControllerFirmwareUpdateReport(current.board, { firmwareVersion })
      : current.board
    const changes: Partial<Omit<ControllerProfile, 'id'>> = {
      ...(active.deviceId && current.deviceId !== active.deviceId ? { deviceId: active.deviceId } : {}),
      ...(nameUntouched && liveName
        && (current.name !== liveName || current.lastKnownDeviceName !== liveName)
        ? { name: liveName, lastKnownDeviceName: liveName }
        : {}),
      ...(current.lastSeenIp !== active.ip ? { lastSeenIp: active.ip } : {}),
      ...(pixelCount !== undefined && current.lastKnownPixelCount !== pixelCount
        ? { lastKnownPixelCount: pixelCount }
        : {}),
      ...(installedMapSnapshot
        ? {
            lastKnownInstalledMap: installedMapSnapshot,
            ...(installedMapSnapshot.status === 'present'
              ? { lastKnownMapDim: installedMapSnapshot.dimension }
              : {}),
          }
        : {}),
      ...(board !== current.board
        ? { board }
        : {}),
    }
    if (Object.keys(changes).length === 0) return
    const nameOpBefore = profileNameWriteOp.get(profileId)
    const write = get().updateProfile(profileId, changes)
    // updateProfile records the name write op synchronously, so right after
    // the call it is this write's op. It becomes refresh-owned only once the
    // durable write settles: while it is in flight no other refresh may treat
    // it as ours, and a rejected write hands the op back so a rolled-back
    // name never counts as refresh ownership.
    const nameOp = changes.name ? profileNameWriteOp.get(profileId) : undefined
    try {
      await write
    } catch (error) {
      if (nameOp !== undefined && profileNameWriteOp.get(profileId) === nameOp) {
        if (nameOpBefore === undefined) profileNameWriteOp.delete(profileId)
        else profileNameWriteOp.set(profileId, nameOpBefore)
      }
      throw error
    }
    if (nameOp !== undefined) {
      const ops = liveMetadataNameWriteOps.get(profileId) ?? new Set<number>()
      ops.add(nameOp)
      liveMetadataNameWriteOps.set(profileId, ops)
    }
  },
}))
