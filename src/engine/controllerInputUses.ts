import {
  analogPinsForBoard,
  availableAnalogPins,
  controllerInputPinLabel,
  globalInputUses,
  validateControllerProfile,
  type ControllerInput,
  type ControllerProfile,
  type ControllerProfileValidationIssue,
  type GlobalInputUse,
  type PatternBinding,
} from './controllerProfile'

/** Whether a configured use would emit code for the profile as it stands.
 * This is a pure statement about configuration, never about live hardware. */
export type ControllerInputUseState = 'live' | 'blocked'

/** A use sentence split so the component can set identifiers in mono and the
 * surrounding prose in sans. */
export interface ControllerUseDetail {
  lead: string
  code: string
  trail?: string
}

export interface ControllerBrightnessUse {
  kind: 'brightness'
  label: 'Brightness'
  /** 'every Pattern', or 'every Pattern except Caustics' when a Pattern use on
   * this same input takes precedence while that Pattern runs. */
  scope: string
  exceptPatternLabels: string[]
  state: ControllerInputUseState
}

export interface ControllerPatternUse {
  kind: 'pattern'
  bindingId: string
  patternId: string
  label: string
  /** True when no name is known for the stored Pattern id. */
  patternUnknown: boolean
  detail: ControllerUseDetail
  overridesBrightness: boolean
  state: ControllerInputUseState
}

export interface ControllerNoUse {
  kind: 'none'
  label: 'Nothing yet'
  detail: 'no Pattern reads it yet'
}

export type ControllerInputUse = ControllerBrightnessUse | ControllerPatternUse | ControllerNoUse

/** A one-click repair for an input-scoped validation error, expressed as the
 * input change to apply. */
export interface ControllerInputCorrection {
  label: string
  change: Partial<ControllerInput>
}

export interface ControllerInputIssue {
  path: string
  message: string
  correction: ControllerInputCorrection | null
}

export interface ControllerInputChip {
  inputId: string
  pin: string
  used: boolean
  issues: ControllerInputIssue[]
}

interface ControllerBindingPresentation {
  overrides: GlobalInputUse[]
  issues: ControllerProfileValidationIssue[]
}

export function describeControllerInputChipsAndBindings(profile: ControllerProfile) {
  const globalUses = globalInputUses(profile)
  const usedIds = new Set([...globalUses.keys(), ...profile.patternBindings.map(({ inputId }) => inputId)])
  const inputs: ControllerInputChip[] = [...profile.inputs]
    .sort((left, right) => left.pin - right.pin)
    .map(({ id, pin }) => ({ inputId: id, pin: controllerInputPinLabel(pin), used: usedIds.has(id), issues: [] }))
  const bindings = new Map<string, ControllerBindingPresentation>(
    profile.patternBindings.map(({ id, inputId }) => [id, { overrides: [...(globalUses.get(inputId) ?? [])], issues: [] }]),
  )
  const profileIssues: ControllerProfileValidationIssue[] = []
  for (const issue of validateControllerProfile(profile).errors) {
    const inputId = /^inputs\.(.+)\.(?:pin|signal|smoothing|fallback)$/.exec(issue.path)?.[1]
      ?? (issue.path.startsWith('inputs.') ? issue.path.slice('inputs.'.length) : undefined)
    const input = inputs.find((chip) => chip.inputId === inputId)
    const bindingId = /^patternBindings\.(.+)\.(?:inputId|target(?:\.quantize)?)$/.exec(issue.path)?.[1]
    const binding = bindingId === undefined ? undefined : bindings.get(bindingId)
    if (input) input.issues.push({ ...issue, correction: correctionFor(issue.path, profile, input.inputId) })
    else if (binding) binding.issues.push(issue)
    else profileIssues.push(issue)
  }
  return { inputs, bindings, profileIssues }
}

export interface ControllerInputPresentation {
  inputId: string
  /** 'IO33' — the machine anchor for the card. */
  pin: string
  /** Terse physical facts, already formatted: signal, smoothing, fallback, direction. */
  physical: string[]
  brightnessAssigned: boolean
  uses: ControllerInputUse[]
  issues: ControllerInputIssue[]
  state: 'live' | 'idle' | 'error'
}

export interface ControllerInputUsesView {
  inputs: ControllerInputPresentation[]
  /** Validation errors that do not belong to one input; the page banner owns these. */
  profileIssues: ControllerProfileValidationIssue[]
}

export interface DescribeControllerInputUsesOptions {
  /** Display names for bound Pattern ids. Missing ids fall back to the id. */
  patternNames?: Record<string, string>
}

export function controllerUseDetailText(detail: ControllerUseDetail): string {
  return [detail.lead, detail.code, detail.trail].filter(Boolean).join(' ')
}

export function describeControllerInputUses(
  profile: ControllerProfile,
  options: DescribeControllerInputUsesOptions = {},
): ControllerInputUsesView {
  const issuesByInput = new Map<string, ControllerInputIssue[]>()
  const profileIssues: ControllerProfileValidationIssue[] = []
  for (const issue of validateControllerProfile(profile).errors) {
    const inputId = inputIdForPath(issue.path, profile)
    if (!inputId) {
      profileIssues.push(issue)
      continue
    }
    const bucket = issuesByInput.get(inputId) ?? []
    bucket.push({ ...issue, correction: correctionFor(issue.path, profile, inputId) })
    issuesByInput.set(inputId, bucket)
  }

  const brightness = profile.globalTransforms.find(
    (transform) => transform.type === 'hardware-brightness' && transform.enabled,
  )
  const brightnessInputId = brightness && brightness.type === 'hardware-brightness'
    ? brightness.inputId
    : null

  const inputs = profile.inputs.map((input) => {
    const issues = issuesByInput.get(input.id) ?? []
    const bindings = profile.patternBindings.filter((binding) => binding.inputId === input.id)
    const brightnessAssigned = brightnessInputId === input.id
    const uses: ControllerInputUse[] = []

    if (brightnessAssigned) {
      const exceptPatternLabels = distinct(
        bindings.map((binding) => patternLabel(binding.patternId, options.patternNames)),
      )
      uses.push({
        kind: 'brightness',
        label: 'Brightness',
        scope: brightnessScope(exceptPatternLabels),
        exceptPatternLabels,
        state: input.signal === 'analog' ? 'live' : 'blocked',
      })
    }

    for (const binding of bindings) {
      const label = patternLabel(binding.patternId, options.patternNames)
      const blocked = issues.some((issue) => issue.path.startsWith(`patternBindings.${binding.id}.`))
      uses.push({
        kind: 'pattern',
        bindingId: binding.id,
        patternId: binding.patternId,
        label,
        patternUnknown: label === binding.patternId,
        detail: describeBindingTarget(binding),
        overridesBrightness: brightnessAssigned,
        state: blocked ? 'blocked' : 'live',
      })
    }

    if (uses.length === 0) {
      uses.push({ kind: 'none', label: 'Nothing yet', detail: 'no Pattern reads it yet' })
    }

    return {
      inputId: input.id,
      pin: controllerInputPinLabel(input.pin),
      physical: describePhysicalInput(input),
      brightnessAssigned,
      uses,
      issues,
      state: inputState(uses, issues),
    }
  })

  return { inputs, profileIssues }
}

export function describePhysicalInput(input: ControllerInput): string[] {
  return [
    input.signal,
    `smooth ${formatPercent(input.smoothing)}`,
    `fallback ${formatPercent(input.fallback)}`,
    input.invert ? '1 -> 0' : '0 -> 1',
  ]
}

function describeBindingTarget(binding: PatternBinding): ControllerUseDetail {
  const target = binding.target
  if (target.kind === 'call-exported-slider') {
    return { lead: 'drives exported slider', code: target.name }
  }
  if (target.kind === 'call-function') {
    return { lead: 'calls', code: `${target.name}()` }
  }
  const range = `over ${formatNumber(target.min)} to ${formatNumber(target.max)}`
  return {
    lead: 'assigns',
    code: target.name,
    trail: target.quantize ? `${range} in steps of ${formatNumber(target.quantize)}` : range,
  }
}

function brightnessScope(exceptPatternLabels: string[]): string {
  if (exceptPatternLabels.length === 0) return 'every Pattern'
  return `every Pattern except ${formatList(exceptPatternLabels)}`
}

function inputState(
  uses: ControllerInputUse[],
  issues: ControllerInputIssue[],
): ControllerInputPresentation['state'] {
  if (issues.length > 0) return 'error'
  return uses.some((use) => use.kind !== 'none' && use.state === 'live') ? 'live' : 'idle'
}

function inputIdForPath(path: string, profile: ControllerProfile): string | null {
  const inputMatch = /^inputs\.([^.]+)\./.exec(path)
  if (inputMatch) {
    const inputId = inputMatch[1]
    return profile.inputs.some((input) => input.id === inputId) ? inputId : null
  }
  const bindingMatch = /^patternBindings\.([^.]+)\./.exec(path)
  if (!bindingMatch) return null
  const inputId = profile.patternBindings.find((binding) => binding.id === bindingMatch[1])?.inputId
  return inputId && profile.inputs.some((input) => input.id === inputId) ? inputId : null
}

/** A correction has to satisfy every validation rule at once, not just the one
 * it is offered against: the persistence gate refuses a profile that still holds
 * a record issue, so a partial repair is optimistically applied and then rolled
 * straight back. When no change can satisfy them all, offer none (#772). */
function correctionFor(
  path: string,
  profile: ControllerProfile,
  inputId: string,
): ControllerInputCorrection | null {
  const input = profile.inputs.find((candidate) => candidate.id === inputId)
  if (!input || input.signal !== 'analog' || path !== `inputs.${inputId}.pin`
    || analogPinsForBoard(profile.board).includes(input.pin)) return null
  // Both pin diagnostics use this path when the incapable pin is shared.
  if (profile.inputs.filter((other) => other.pin === input.pin).length > 1) return null
  const [pin] = availableAnalogPins(profile, inputId)
  if (pin === undefined) return null
  const candidate = {
    ...profile,
    inputs: profile.inputs.map((other) => other.id === inputId ? { ...other, pin } : other),
  }
  return validateControllerProfile(candidate).ok
    ? { label: `Move to ${controllerInputPinLabel(pin)}`, change: { pin } }
    : null
}

function patternLabel(patternId: string, names: Record<string, string> | undefined): string {
  const name = names?.[patternId]?.trim()
  return name ? name : patternId
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function formatList(values: string[]): string {
  if (values.length <= 1) return values.join('')
  if (values.length === 2) return `${values[0]} and ${values[1]}`
  return `${values.slice(0, -1).join(', ')}, and ${values[values.length - 1]}`
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)))
}
