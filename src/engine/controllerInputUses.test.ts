import { describe, expect, it } from 'vitest'
import {
  controllerUseDetailText,
  describeControllerInputChipsAndBindings,
  describeControllerInputUses,
  type ControllerInputCorrection,
  type ControllerInputUse,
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

function useKinds(uses: ControllerInputUse[]): string[] {
  return uses.map((use) => use.kind)
}

/** Apply an offered correction exactly as the input card does. */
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
    const view = describeControllerInputChipsAndBindings(profile)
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

  it('describes the physical definition of every input without mutating the profile', () => {
    const profile = profileWith()
    const before = structuredClone(profile)

    const view = describeControllerInputUses(profile)

    expect(view.inputs).toHaveLength(1)
    expect(view.inputs[0]).toMatchObject({
      inputId: 'pot0',
      pin: 'IO33',
      physical: ['analog', 'smooth 20%', 'fallback 50%', '1 -> 0'],
      state: 'live',
    })
    expect(profile).toEqual(before)
  })

  it('reports an enabled brightness transform as a use of the input it names', () => {
    const view = describeControllerInputUses(profileWith())

    expect(useKinds(view.inputs[0].uses)).toEqual(['brightness'])
    expect(view.inputs[0].uses[0]).toMatchObject({
      kind: 'brightness',
      label: 'Brightness',
      scope: 'every Pattern',
      state: 'live',
    })
    expect(view.inputs[0].brightnessAssigned).toBe(true)
  })

  it('does not revive a retired role annotation when no transform assigns brightness', () => {
    const legacyInput = {
      ...profileWith().inputs[0],
      role: 'brightness',
    } as ControllerProfile['inputs'][number] & { role: string }
    const profile = profileWith({
      inputs: [legacyInput],
      globalTransforms: [brightnessTransform({ enabled: false, inputId: '' }), powerCap],
    })

    expect(useKinds(describeControllerInputUses(profile).inputs[0].uses)).toEqual(['none'])
  })

  it('treats the transform as authoritative when legacy input roles disagree', () => {
    const oldBrightnessInput = {
      ...profileWith().inputs[0],
      role: 'brightness',
    } as ControllerProfile['inputs'][number] & { role: string }
    const assignedInput = {
      id: 'pot1',
      pin: 34,
      signal: 'analog' as const,
      role: 'next-pattern',
      smoothing: 0.2,
      fallback: 0.5,
      invert: false,
    }
    const profile = profileWith({
      inputs: [oldBrightnessInput, assignedInput],
      globalTransforms: [brightnessTransform({ inputId: 'pot1' }), powerCap],
    })

    const view = describeControllerInputUses(profile)

    expect(view.inputs.map((input) => input.brightnessAssigned)).toEqual([false, true])
    expect(view.inputs.map((input) => useKinds(input.uses))).toEqual([['none'], ['brightness']])
  })

  it('states the Pattern exception in the brightness scope instead of repeating it', () => {
    const profile = profileWith({
      patternBindings: [
        {
          id: 'b1',
          patternId: 'pat-caustics',
          inputId: 'pot0',
          target: { kind: 'call-exported-slider', name: 'sliderSpeed' },
        },
      ],
    })

    const view = describeControllerInputUses(profile, {
      patternNames: { 'pat-caustics': 'Caustics' },
    })
    const [brightness, pattern] = view.inputs[0].uses

    expect(brightness).toMatchObject({ kind: 'brightness', scope: 'every Pattern except Caustics' })
    expect(pattern).toMatchObject({
      kind: 'pattern',
      bindingId: 'b1',
      patternId: 'pat-caustics',
      label: 'Caustics',
      overridesBrightness: true,
    })
    expect(pattern.kind === 'pattern' && controllerUseDetailText(pattern.detail)).toBe(
      'drives exported slider sliderSpeed',
    )
  })

  it('lists every excepting Pattern in the brightness scope', () => {
    const profile = profileWith({
      patternBindings: [
        { id: 'b1', patternId: 'a', inputId: 'pot0', target: { kind: 'call-function', name: 'burst' } },
        { id: 'b2', patternId: 'b', inputId: 'pot0', target: { kind: 'call-function', name: 'burst' } },
        { id: 'b3', patternId: 'c', inputId: 'pot0', target: { kind: 'call-function', name: 'burst' } },
      ],
    })

    const view = describeControllerInputUses(profile, {
      patternNames: { a: 'Aurora', b: 'Blaze', c: 'Caustics' },
    })

    expect(view.inputs[0].uses[0]).toMatchObject({
      scope: 'every Pattern except Aurora, Blaze, and Caustics',
    })
  })

  it('describes each binding target kind in the language of the Pattern', () => {
    const profile = profileWith({
      globalTransforms: [brightnessTransform({ enabled: false, inputId: '' }), powerCap],
      patternBindings: [
        { id: 'b1', patternId: 'p', inputId: 'pot0', target: { kind: 'call-function', name: 'triggerBurst' } },
        {
          id: 'b2',
          patternId: 'p',
          inputId: 'pot0',
          target: { kind: 'assign-variable', name: 'speed', min: 0, max: 4 },
        },
        {
          id: 'b3',
          patternId: 'p',
          inputId: 'pot0',
          target: { kind: 'assign-variable', name: 'steps', min: 0, max: 8, quantize: 1 },
        },
      ],
    })

    const view = describeControllerInputUses(profile, { patternNames: { p: 'Line Dancer' } })
    const details = view.inputs[0].uses
      .filter((use) => use.kind === 'pattern')
      .map((use) => controllerUseDetailText(use.detail))

    expect(details).toEqual([
      'calls triggerBurst()',
      'assigns speed over 0 to 4',
      'assigns steps over 0 to 8 in steps of 1',
    ])
  })

  it('gives an unused input an explicit state rather than silence', () => {
    const profile = profileWith({
      globalTransforms: [brightnessTransform({ enabled: false, inputId: '' }), powerCap],
    })

    const view = describeControllerInputUses(profile)

    expect(view.inputs[0].uses).toEqual([
      { kind: 'none', label: 'Nothing yet', detail: 'no Pattern reads it yet' },
    ])
    expect(view.inputs[0].state).toBe('idle')
    expect(view.inputs[0].brightnessAssigned).toBe(false)
  })

  it('leaves an input untouched when brightness names a different input', () => {
    const profile = profileWith({
      inputs: [
        ...profileWith().inputs,
        { id: 'pot1', pin: 34, signal: 'analog', smoothing: 0.2, fallback: 0.5, invert: false },
      ],
    })

    const view = describeControllerInputUses(profile)

    expect(view.inputs.map((input) => input.brightnessAssigned)).toEqual([true, false])
    expect(useKinds(view.inputs[1].uses)).toEqual(['none'])
  })

  it('shows a stored digital input as a record issue with no one-click correction', () => {
    const profile = profileWith()
    const invalid = { ...profile, inputs: [{ ...profile.inputs[0], signal: 'digital' }] } as unknown as ControllerProfile
    const [input] = describeControllerInputUses(invalid).inputs

    expect(input.state).toBe('error')
    expect(input.uses[0]).toMatchObject({ kind: 'brightness', state: 'blocked' })
    expect(input.issues).toEqual([
      { path: 'inputs.pot0.signal', message: 'Input "pot0" must use an analog signal.', correction: null },
    ])
  })

  it('preserves a valid free-pin correction for an analog input on an incapable pin', () => {
    const base = profileWith()
    const profile = profileWith({ inputs: [base.inputs[0], { ...base.inputs[0], id: 'pot1', pin: 25 }] })
    const [issue] = describeControllerInputUses(profile).inputs[1].issues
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
    const [sibling, misplaced] = describeControllerInputUses(profile).inputs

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
      expect(describeControllerInputUses(profile).inputs[1].issues).toEqual([
        expect.objectContaining({ path: 'inputs.pot1.pin', correction: null }),
      ])
    }
  })

  it('keeps profile-level errors out of the input cards', () => {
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
  ])('puts an invalid Pattern use on its owning input: $name', ({ target, issuePath }) => {
    const profile = profileWith({
      globalTransforms: [brightnessTransform({ enabled: false, inputId: '' }), powerCap],
      patternBindings: [{ id: 'b1', patternId: 'pat-line', inputId: 'pot0', target }],
    })

    const view = describeControllerInputUses(profile, { patternNames: { 'pat-line': 'Line Dancer' } })
    const [input] = view.inputs

    expect(input.state).toBe('error')
    expect(input.issues).toEqual([
      expect.objectContaining({ path: issuePath, correction: null }),
    ])
    expect(input.uses[0]).toMatchObject({
      kind: 'pattern',
      bindingId: 'b1',
      label: 'Line Dancer',
      state: 'blocked',
    })
    expect(view.profileIssues).toEqual([])
  })

  it('falls back to the stored Pattern id when no name is known', () => {
    const profile = profileWith({
      patternBindings: [
        { id: 'b1', patternId: 'pat-gone', inputId: 'pot0', target: { kind: 'call-function', name: 'burst' } },
      ],
    })

    const view = describeControllerInputUses(profile)

    expect(view.inputs[0].uses[1]).toMatchObject({ label: 'pat-gone', patternUnknown: true })
    expect(view.inputs[0].uses[0]).toMatchObject({ scope: 'every Pattern except pat-gone' })
  })
})
