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
} from './controllerProfile'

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

export interface ControllerBindingPresentation {
  overrides: GlobalInputUse[]
  issues: ControllerProfileValidationIssue[]
}

export function describeControllerInputUses(profile: ControllerProfile) {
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
