import { describe, expect, it } from 'vitest'
import {
  validateControllerProfile,
  wrapperInputsFor,
  type ControllerProfile,
  type GlobalInputUse,
  type GlobalTransform,
} from './controllerProfile'
import {
  chooseWrapper,
  wrapperChoiceFor,
  wrapperInputOptions,
  type WrapperChoice,
} from './controllerWrapperChoice'

const rows = ['slow-mo', 'dreamy', 'hardware-brightness'] as const
const inputs = [
  { id: 'a', pin: 36 },
  { id: 'b', pin: 34 },
  { id: 'c', pin: 33 },
].map((input) => ({ ...input, signal: 'analog' as const, smoothing: 0.2, fallback: 0.1, invert: false }))

const power: GlobalTransform = {
  id: 'power', type: 'power-cap', enabled: true,
  mixinId: 'builtin:power-cap', mode: 'derived', maxDuty: 0.23,
  provenance: { targetAmps: 3.5, brightness: 1 },
}

function profile(count = inputs.length): ControllerProfile {
  return {
    id: 'controller', name: 'Fixture', updatedAt: 1,
    board: { kind: 'pixelblaze-v3-standard', hardwareRevision: 3.5 },
    inputs: inputs.slice(0, count),
    globalTransforms: [power],
    patternBindings: count ? [{
      id: 'override', patternId: 'opt-out', inputId: 'a',
      target: { kind: 'call-exported-slider', name: 'sliderSpeed' },
    }] : [],
  }
}

type Model = Record<GlobalInputUse, WrapperChoice>

const off: Model = { 'slow-mo': 'off', dreamy: 'off', 'hardware-brightness': 'off' }

function choices(use: GlobalInputUse, available = inputs): WrapperChoice[] {
  return ['off', ...(use === 'hardware-brightness' ? [] : ['slider' as const]),
    ...available.map(({ id }) => `input:${id}` as const)]
}

function transformsFor(model: Model): GlobalTransform[] {
  return [power, ...rows.map((row): GlobalTransform => {
    const value = model[row]
    const inputId = value === 'off' || value === 'slider' ? '' : value.slice('input:'.length)
    if (row === 'hardware-brightness') return {
      id: 'legacy-bright', type: row, enabled: value !== 'off',
      mode: 'multiply-output', mixinId: 'builtin:hardware-brightness', inputId,
    }
    return {
      id: `legacy-${row}`, type: row, enabled: value !== 'off',
      ...(inputId ? { inputId } : {}),
    }
  })]
}

function displayed(p: ControllerProfile) {
  return Object.fromEntries(rows.map((row) => [row, wrapperChoiceFor(p, row)]))
}

describe('Controller Wrapper choices (#1300)', () => {
  it.each(rows)('stores the complete %s transition table, including each donor', (row) => {
    for (const from of choices(row).filter((value) => value !== 'input:b' && value !== 'input:c')) {
      for (const to of choices(row).filter((value) => value !== 'input:c')) {
        const donors = to === 'input:b' ? [null, ...rows.filter((other) => row !== other)] : [null]
        for (const donor of donors) {
          const before = { ...off, [row]: from, ...(donor ? { [donor]: 'input:b' } : {}) }
          const p = { ...profile(), globalTransforms: transformsFor(before) }
          const after = chooseWrapper(p, row, to)
          const expected = { ...before, [row]: to, ...(donor ? { [donor]: offOrSlider(donor) } : {}) }
          expect(after.globalTransforms, `${from} → ${to}, donor ${donor}`).toEqual(transformsFor(expected))
          expect(p.globalTransforms).toEqual(transformsFor(before))
          expect(after.inputs).toBe(p.inputs)
          expect(after.patternBindings).toBe(p.patternBindings)
          expect(displayed(after)).toEqual(expected)
          expect(validateControllerProfile(after)).toEqual({ ok: true, errors: [] })
          if (from === to) expect(after).toBe(p)
        }
      }
    }
  })

  it('creates missing Brightness on takeover and avoids a colliding transform ID', () => {
    const cap = { ...power, id: 'hardware-brightness' }
    const slow = { id: 'tempo', type: 'slow-mo', enabled: true, inputId: 'a' } as const
    const p = { ...profile(), globalTransforms: [cap, slow] }
    expect(wrapperChoiceFor(p, 'hardware-brightness')).toBe('off')
    expect(chooseWrapper(p, 'hardware-brightness', 'off')).toBe(p)
    expect(chooseWrapper(p, 'hardware-brightness', 'slider')).toBe(p)
    expect(chooseWrapper(p, 'dreamy', 'input:missing')).toBe(p)
    const result = chooseWrapper(p, 'hardware-brightness', 'input:a')
    expect(result.globalTransforms).toEqual([
      cap,
      { id: 'tempo', type: 'slow-mo', enabled: true },
      {
        id: 'hardware-brightness2', type: 'hardware-brightness', enabled: true,
        mixinId: 'builtin:hardware-brightness', mode: 'multiply-output', inputId: 'a',
      },
    ])
    expect(validateControllerProfile(result).ok).toBe(true)
    expect(wrapperInputOptions(result)).toEqual([
      { value: 'input:c', label: 'IO33' },
      { value: 'input:b', label: 'IO34' },
      { value: 'input:a', label: 'IO36' },
    ])
  })

  it.each([0, 1, 2, 3])('checks every reachable choice and successor with %i inputs', (count) => {
    const initial = profile(count)
    const queue: Array<{ actual: ControllerProfile; model: Model }> = [{ actual: initial, model: off }]
    const seen = new Set<string>([JSON.stringify(off)])
    for (let i = 0; i < queue.length; i += 1) {
      const { actual, model } = queue[i]
      for (const row of rows) {
        for (const value of choices(row, initial.inputs)) {
          const nextModel = { ...model, [row]: value }
          if (value.startsWith('input:')) {
            for (const other of rows) {
              if (other !== row && model[other] === value) nextModel[other] = offOrSlider(other)
            }
          }
          const next = chooseWrapper(actual, row, value)
          expect(validateControllerProfile(next).ok).toBe(true)
          const shown = displayed(next)
          const assigned = Object.values(shown).filter((choice) => choice.startsWith('input:'))
          expect(new Set(assigned).size).toBe(assigned.length)
          expect(shown).toEqual(nextModel)
          expect(displayed(actual)).toEqual(model)
          expect(next.patternBindings).toBe(initial.patternBindings)
          expect(next.globalTransforms[0]).toBe(power)
          const timingOwners = (['slow-mo', 'dreamy'] as const).filter((type) => nextModel[type] === 'input:a')
          for (const type of timingOwners) {
            expect(wrapperInputsFor(next, 'regular')[type]).toBe(initial.inputs[0])
            expect(wrapperInputsFor(next, 'opt-out')[type]).toBeUndefined()
          }
          if (value === model[row]) expect(next).toBe(actual)
          const key = JSON.stringify(nextModel)
          if (!seen.has(key)) {
            seen.add(key)
            queue.push({ actual: next, model: nextModel })
          }
        }
      }
    }
    expect(seen.size).toBe([4, 12, 30, 64][count])
  })

  it('exchanges timing inputs, moves Brightness out and back, then releases to Off and Slider', () => {
    let p = profile()
    const set = (row: GlobalInputUse, choice: WrapperChoice) => { p = chooseWrapper(p, row, choice) }
    set('slow-mo', 'input:a')
    set('dreamy', 'input:b')
    set('dreamy', 'input:a')
    expect(displayed(p)).toEqual({ ...off, 'slow-mo': 'slider', dreamy: 'input:a' })
    set('slow-mo', 'input:b')
    set('hardware-brightness', 'input:c')
    set('slow-mo', 'input:c')
    expect(displayed(p)).toEqual({ ...off, 'slow-mo': 'input:c', dreamy: 'input:a' })
    set('hardware-brightness', 'input:c')
    expect(displayed(p)).toEqual({ 'slow-mo': 'slider', dreamy: 'input:a', 'hardware-brightness': 'input:c' })
    set('dreamy', 'off')
    expect(displayed(p).dreamy).toBe('off')
    set('dreamy', 'slider')
    expect(displayed(p).dreamy).toBe('slider')
    expect(validateControllerProfile(p).ok).toBe(true)
  })
})

function offOrSlider(owner: GlobalInputUse): WrapperChoice {
  return owner === 'hardware-brightness' ? 'off' : 'slider'
}
