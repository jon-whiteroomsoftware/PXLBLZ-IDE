import { describe, expect, it } from 'vitest'
import {
  describeControllerInputUses,
  type ControllerInputCorrection,
} from './controllerInputUses'
import {
  validateControllerProfile,
  globalInputUsesOverriddenBy,
  type ControllerProfile,
  type GlobalTransform,
} from './controllerProfile'

function brightnessTransform(changes: Partial<{ enabled: boolean; inputId: string }> = {}): GlobalTransform {
  return {
    id: 'hardware-brightness',
    type: 'hardware-brightness',
    enabled: changes.enabled ?? true,
    mixinId: 'builtin:hardware-brightness',
    inputId: changes.inputId ?? 'pot0',
    mode: 'multiply-output',
  }
}

const powerCap: GlobalTransform = {
  id: 'power-cap',
  type: 'power-cap',
  enabled: false,
  mixinId: 'builtin:power-cap',
  mode: 'direct',
  maxDuty: 0.25,
}

function profileWith(changes: Partial<ControllerProfile> = {}): ControllerProfile {
  return {
    id: 'ctrl-1',
    name: 'Burner bag',
    board: { kind: 'pixelblaze-v3-standard', hardwareRevision: 3.5 },
    inputs: [
      { id: 'pot0', pin: 33, signal: 'analog', smoothing: 0.2, fallback: 0.5, invert: true },
    ],
    globalTransforms: [brightnessTransform(), powerCap],
    patternBindings: [],
    updatedAt: 1,
    ...changes,
  }
}

/** Apply an offered correction exactly as the tuning panel does. */
function applyCorrection(
  profile: ControllerProfile,
  inputId: string,
  correction: ControllerInputCorrection,
): ControllerProfile {
  return {
    ...profile,
    inputs: profile.inputs.map((input) => (
      input.id === inputId ? { ...input, ...correction.change } : input
    )),
  }
}

describe('describeControllerInputUses', () => {
  it('projects chips by numeric pin and diagnoses bindings separately', () => {
    const base = profileWith()
    const [input] = base.inputs
    const profile = profileWith({
      inputs: [
        { ...input, id: 'idle', pin: 39 },
        { ...input, id: 'dream', pin: 35 },
        { ...input, id: 'slow', pin: 34 },
        input,
        { ...input, id: 'local', pin: 36 },
      ],
      globalTransforms: [
        brightnessTransform(),
        { id: 'slow-mo', type: 'slow-mo', enabled: true, inputId: 'slow' },
        { id: 'dreamy', type: 'dreamy', enabled: true, inputId: 'dream' },
      ],
      patternBindings: ['pot0', 'slow', 'local'].map((inputId) => ({
        id: inputId,
        inputId,
        patternId: 'wash',
        target: { kind: 'assign-variable', name: 'gain', min: 1, max: inputId === 'slow' ? 0 : 2 },
      })),
    })
    const original = structuredClone(profile)
    const view = describeControllerInputUses(profile)
    expect(view.inputs).toEqual([
      { inputId: 'pot0', pin: 'IO33', used: true, issues: [] },
      { inputId: 'slow', pin: 'IO34', used: true, issues: [] },
      { inputId: 'dream', pin: 'IO35', used: true, issues: [] },
      { inputId: 'local', pin: 'IO36', used: true, issues: [] },
      { inputId: 'idle', pin: 'IO39', used: false, issues: [] },
    ])
    for (const binding of profile.patternBindings) {
      expect(view.bindings.get(binding.id)?.overrides).toEqual(globalInputUsesOverriddenBy(profile, binding))
    }
    expect(view.bindings.get('slow')?.issues).toEqual([
      expect.objectContaining({ path: 'patternBindings.slow.target' }),
    ])
    expect(view.profileIssues).toEqual([])
    expect(profile).toEqual(original)
  })

  it('shows a stored digital input as a record issue with no one-click correction', () => {
    const profile = profileWith()
    const invalid = { ...profile, inputs: [{ ...profile.inputs[0], signal: 'digital' }] } as unknown as ControllerProfile
    const [input] = describeControllerInputUses(invalid).inputs

    expect(input.issues).toEqual([
      { path: 'inputs.pot0.signal', message: 'Input "pot0" must use an analog signal.', correction: null },
    ])
  })

  it('preserves a valid free-pin correction for an analog input on an incapable pin', () => {
    const base = profileWith()
    const profile = profileWith({ inputs: [base.inputs[0], { ...base.inputs[0], id: 'pot1', pin: 25 }] })
    const [issue] = describeControllerInputUses(profile).inputs.find(({ inputId }) => inputId === 'pot1')!.issues
    expect(issue).toEqual({
      path: 'inputs.pot1.pin',
      message: 'Input "pot1" uses IO25 for analog input, but pixelblaze-v3-standard analog inputs are IO33, IO34, IO35, IO36, IO39.',
      correction: { label: 'Move to IO34', change: { pin: 34 } },
    })
    expect(validateControllerProfile(applyCorrection(profile, 'pot1', issue.correction!))).toEqual({ ok: true, errors: [] })
  })

  it('offers no pin correction when the moved profile would still be invalid', () => {
    const base = profileWith()
    const profile = profileWith({ inputs: [
      { ...base.inputs[0], smoothing: 2 },
      { ...base.inputs[0], id: 'pot1', pin: 25 },
    ] })
    const [misplaced, sibling] = describeControllerInputUses(profile).inputs

    expect(sibling.issues).toEqual([
      expect.objectContaining({ path: 'inputs.pot0.smoothing', correction: null }),
    ])
    expect(misplaced.issues).toEqual([
      expect.objectContaining({ path: 'inputs.pot1.pin', correction: null }),
    ])
  })

  it('does not offer a correction on either diagnostic for a shared incapable pin', () => {
    const base = profileWith()
    const first = { ...base.inputs[0], pin: 25 }
    const profile = profileWith({ inputs: [first, { ...first, id: 'pot1' }] })
    const [sibling, misplaced] = describeControllerInputUses(profile).inputs

    expect(sibling.issues).toEqual([
      expect.objectContaining({ path: 'inputs.pot0.pin', correction: null }),
    ])
    expect(misplaced.issues).toEqual([
      expect.objectContaining({
        path: 'inputs.pot1.pin',
        message: expect.stringContaining('uses IO25 for analog input'),
        correction: null,
      }),
      {
        path: 'inputs.pot1.pin',
        message: 'IO25 is assigned to more than one input.',
        correction: null,
      },
    ])
  })

  it('offers no one-click pin correction for a shared pin or an exhausted board', () => {
    const base = profileWith()
    for (const pin of [33, 25]) {
      const profile = profileWith({
        board: { kind: 'pixelblaze-v3-standard', hardwareRevision: 3.4 },
        inputs: [base.inputs[0], { ...base.inputs[0], id: 'pot1', pin }],
      })
      expect(describeControllerInputUses(profile).inputs.find(({ inputId }) => inputId === 'pot1')?.issues).toEqual([
        expect.objectContaining({ path: 'inputs.pot1.pin', correction: null }),
      ])
    }
  })

  it('keeps profile-level errors out of chips and binding rows', () => {
    const profile = profileWith({
      globalTransforms: [brightnessTransform({ inputId: 'ghost' }), powerCap],
    })

    const view = describeControllerInputUses(profile)

    expect(view.inputs[0].issues).toEqual([])
    expect(view.profileIssues.map((issue) => issue.message)).toEqual([
      'Global transform "hardware-brightness" references missing input "ghost".',
    ])
  })

  it.each([
    {
      name: 'reversed assignment range',
      target: { kind: 'assign-variable' as const, name: 'speed', min: 1, max: 1 },
      issuePath: 'patternBindings.b1.target',
    },
    {
      name: 'non-positive quantization',
      target: { kind: 'assign-variable' as const, name: 'steps', min: 0, max: 8, quantize: 0 },
      issuePath: 'patternBindings.b1.target.quantize',
    },
  ])('keeps a blocked target issue on its binding row: $name', ({ target, issuePath }) => {
    const profile = profileWith({
      globalTransforms: [brightnessTransform({ enabled: false, inputId: '' }), powerCap],
      patternBindings: [{ id: 'b1', patternId: 'pat-line', inputId: 'pot0', target }],
    })

    const view = describeControllerInputUses(profile)
    expect(view.inputs[0].issues).toEqual([])
    expect(view.bindings.get('b1')?.issues).toEqual([expect.objectContaining({ path: issuePath })])
    expect(view.profileIssues).toEqual([])
  })
})
