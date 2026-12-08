import {
  availableGlobalTransformId,
  bindGlobalInputUse,
  controllerInputPinLabel,
  unassignedHardwareBrightness,
  withoutWrapperInput,
  type ControllerProfile,
  type GlobalInputUse,
  type GlobalTransform,
} from './controllerProfile'

type InputChoice = `input:${string}`
export type WrapperChoice = 'off' | 'slider' | InputChoice

export function wrapperInputOptions(profile: ControllerProfile): Array<{ value: InputChoice; label: string }> {
  return profile.inputs
    .filter((input) => input.signal === 'analog')
    .sort((a, b) => a.pin - b.pin)
    .map(({ id, pin }) => ({ value: `input:${id}`, label: controllerInputPinLabel(pin) }))
}

export function wrapperChoiceFor(profile: ControllerProfile, use: GlobalInputUse): WrapperChoice {
  const active = profile.globalTransforms.find((transform) => transform.type === use && transform.enabled)
  if (!active || active.type === 'power-cap') return 'off'
  if (active.inputId !== undefined && (active.type !== 'hardware-brightness' || active.inputId !== '')) {
    return `input:${active.inputId}`
  }
  return active.type === 'hardware-brightness' ? 'off' : 'slider'
}

/** Apply one radio choice. Returning the original profile also means no write. */
export function chooseWrapper(profile: ControllerProfile, use: GlobalInputUse, choice: WrapperChoice): ControllerProfile {
  if (wrapperChoiceFor(profile, use) === choice) return profile
  const transforms = profile.globalTransforms

  if (choice !== 'off' && choice !== 'slider') {
    const inputId = choice.slice('input:'.length)
    if (!profile.inputs.some((input) => input.id === inputId && input.signal === 'analog')) return profile
    const seeded = use === 'hardware-brightness' && !transforms.some(({ type }) => type === use)
      ? [...transforms, unassignedHardwareBrightness(availableGlobalTransformId(use, transforms))]
      : transforms
    return { ...profile, globalTransforms: bindGlobalInputUse(seeded, use, inputId) }
  }

  if (use === 'hardware-brightness') {
    return choice === 'off'
      ? { ...profile, globalTransforms: bindGlobalInputUse(transforms, use, null) }
      : profile
  }

  const enabled = choice === 'slider'
  let found = false
  const globalTransforms = transforms.map((transform): GlobalTransform => {
    if (transform.type !== use) return transform
    found = true
    return { ...withoutWrapperInput(transform), enabled }
  })
  if (!found) globalTransforms.push({ id: availableGlobalTransformId(use, transforms), type: use, enabled })
  return { ...profile, globalTransforms }
}
