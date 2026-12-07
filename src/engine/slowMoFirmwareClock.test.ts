import { tokenizer } from 'acorn'
import { bundle } from './bundle'
import { prepareControllerArtifactDelivery } from './controllerArtifactDelivery'
import { loadPattern } from './loadPattern'
import { pushPattern } from './pushPattern'
import { createFxShim, createShim } from './shim'
import { emitPatternWrappers, type PatternWrapper } from './slowMo'

const both = ['slow-mo', 'dreamy'] as const
const pixelCount = 82
const points = Array.from({ length: pixelCount }, (_, i) => ({ sample: [i / pixelCount, (i % 7) / 7, (i % 11) / 11] }))
const deltas = [3.125, 5.75, 8.25, 20, 4.375, 16, 7.0625]
const scale = 65536
const clockName = '__pxlblz_slowmo_T'

// Executable source recovered from Bike Lights' Dreamy-only save in #1294.
// ElectroMage's Color twinkle bounce, with comments and trailing whitespace removed.
const bikeTwinkle = [
  'export function beforeRender(delta) {',
  '  t1 = time(.05) * PI2',
  '}',
  'export function render(index) {',
  '  h = 1 + sin(index / 2 + 5 * sin(t1))',
  '  h += time(.1)',
  '  v = (1 + sin(index / 2 + 5 * sin(t1))) / 2',
  '  v = v * v * v * v',
  '  hsv(h, 1, v)',
  '}',
].join('\n')

function runtime(source: string, mode: 'fast' | 'precise') {
  let now = 0
  const config = { mapPoints: points, pixelCount, dimensions: 3 as const, getVirtualTime: () => now }
  const shim = mode === 'precise' ? createFxShim(config) : createShim(config)
  const artifact = bundle(source, {})
  const handle = loadPattern(mode === 'precise' ? artifact.fxCode : artifact.code, {
    ...artifact.metadata,
    patternVars: [...new Set([...artifact.metadata.patternVars, clockName, 't1', 'tick'])],
    runtimeVars: [...(artifact.metadata.runtimeVars ?? []), clockName],
  }, { ...shim.builtins, analogRead: () => 0 })
  return {
    control(name: string, value: number) { handle.controls[name](shim.encodeScalar(value)) },
    read(name: string) { return shim.decodeScalar(handle.getExports()[name] as number) },
    seedClock(value: number) { expect(handle.setRuntimeVar(clockName, shim.encodeScalar(value))).toBe(true) },
    frame(delta: number) {
      now += delta
      handle.beforeRender(shim.encodeScalar(delta))
      return points.map((_, i) => {
        shim.resetCapturedPixel()
        handle.render(shim.encodeScalar(i))
        return shim.capturedPixel()
      })
    },
  }
}

const input = (pin: number) => ({ pin, smoothing: 0.2, fallback: 0.5, invert: false })

it('advances the firmware-parsed Bike Lights compiler input through cold fixed steps and minimum-pot bypass', async () => {
  const delivery = prepareControllerArtifactDelivery({
    source: bikeTwinkle, artifactId: 'twinkle', pixelCount, mapDim: 3, alwaysBundle: true,
    extraPasses: [{ id: 'renderer-adapter', kind: 'renderer-adapter', mapDim: 3 }],
    profile: {
      id: 'bike-probe', name: 'Bike probe', board: { kind: 'pixelblaze-v3-standard' },
      updatedAt: 1, patternBindings: [],
      inputs: both.map((type, i) => ({ id: type, name: type, signal: 'analog', ...input(36 + 3 * i) })),
      globalTransforms: both.map(type => ({ id: type, type, enabled: true, inputId: type })),
    },
  })
  expect(delivery.wrapperOutcome?.applied).toEqual(both)
  expect(delivery.bundled?.metadata.renderFns).toMatchObject({ hasRender: true, hasRender3D: false })
  let compilerInput = ''
  await pushPattern({
    source: delivery.source, controllerId: 'bike-probe', patternId: 'twinkle',
    provider: {
      compile: async source => { compilerInput = source; return new Uint8Array(8) },
      getActiveProgramBytecodeSize: async () => 8,
      pushBytecode: async () => {}, listPrograms: async () => [],
      saveProgram: async () => { throw Error('Unexpected Save') },
    },
    loadBindings: async () => ({}), saveBindings: async () => {},
    loadPushRecords: async () => ({}), savePushRecords: async () => {}, mintId: () => 'test',
  })
  expect(compilerInput).toBe(delivery.source)
  // 3.69 compiles this spelling to identical bytecode as zero, which Precise
  // alone does not model. The generated literal guard covers the new spelling.
  const run = runtime(compilerInput.replace(/0\.0000152587890625/g, '0'), 'precise')
  const capture = (start: number, count: number) => Array.from({ length: count }, (_, i) => {
    const rgb = run.frame(deltas[(start + i) % deltas.length])
    expect(rgb).toHaveLength(pixelCount)
    expect(rgb.every(pixel => pixel.every(Number.isFinite))).toBe(true)
    return { tick: run.read('t1'), rgb }
  })
  for (const samples of [capture(0, 10), capture(10, 50).slice(-10)]) {
    expect(new Set(samples.map(sample => sample.tick)).size).toBeGreaterThan(1)
    expect(new Set(samples.map(sample => JSON.stringify(sample.rgb))).size).toBeGreaterThan(1)
  }
})

it('guards native Wrapper numerals across every Wrapper and input-binding combination', () => {
  // Fractional spellings checked against the Bike Lights (3.69) compiler. An
  // unfamiliar fractional spelling needs its own evidence, not just JS parse.
  const firmwareWords = new Map([
    ['0.015625', 1024], ['0.03', 1966], ['0.2', 13106], ['0.5', 32768], ['0.94', 61602], ['0.97', 63568],
    ['0.0000152587890625', 0],
  ])
  // Existing sample smoothing and bypass thresholds already parse one word
  // low. Preserve their source and flag new shifts rather than retuning them.
  const existingOneWordShifts = new Set(['0.2', '0.94', '0.97'])
  const variants: readonly (readonly PatternWrapper[])[] = [[], ['slow-mo'], ['dreamy'], both]
  for (const wrappers of variants) {
    for (const bound of variants) {
      for (const invert of [false, true]) {
        const inputs = Object.fromEntries(bound.map((type, i) => [type, { ...input(36 + i), invert }]))
        // No authored numbers, so numbers found in the result belong to the Wrapper.
        const { code } = emitPatternWrappers('export function render(i) { rgb(i,i,i) }', pixelCount, wrappers, inputs)
        const tokens = tokenizer(code, { ecmaVersion: 2020, sourceType: 'module' })
        for (const token of tokens) {
          if (token.type.label !== 'num') continue
          const spelling = code.slice(token.start, token.end)
          const value = Number(spelling)
          const word = Math.trunc(value * scale)
          expect(word, spelling).toBeLessThanOrEqual(0x7fffffff)
          expect(word === 0 && value !== 0, spelling).toBe(false)
          if (!/^(0|[1-9]\d*)$/.test(spelling)) {
            const deviceWord = firmwareWords.get(spelling)
            expect(deviceWord, spelling).toBe(word - Number(existingOneWordShifts.has(spelling)))
            expect(deviceWord !== 0 || value === 0, spelling).toBe(true)
          }
        }
      }
    }
  }
})

it.each(['fast', 'precise'] as const)('preserves rate and resumes native phase in %s', mode => {
  const source = 'var tick = 0; export function beforeRender(d) { tick = time(1) }\nexport function render(i) { rgb(tick,0,0) }'
  for (const wrappers of [['slow-mo'], both] as const) {
    const plain = runtime(source, mode)
    const wrapped = runtime(emitPatternWrappers(source, pixelCount, wrappers).code, mode)
    if (wrappers.length === 2) wrapped.control('sliderDreamy', 0.5)
    const advance = (delta: number, native: boolean) => {
      plain.frame(delta)
      wrapped.frame(delta)
      if (native) expect(wrapped.read('tick')).toBe(plain.read('tick'))
    }
    let wall = 0
    for (let i = 0; i < 120; i++) {
      const delta = deltas[i % deltas.length]
      wall += delta
      advance(delta, true)
    }
    expect(Math.abs(wrapped.read(clockName) * scale - wall)).toBeLessThan(1)
    wrapped.control('sliderSlowMo', 0.5)
    for (let i = 0; i < 16; i++) advance(20, false)
    expect(wrapped.read('tick')).toBe((Math.floor(wall) + 5 * 16) / scale)
    wrapped.control('sliderSlowMo', 0)
    for (const delta of deltas) advance(delta, true)
  }
})

it('wraps the emulated 16.16 clock without overflowing frame-delta arithmetic', () => {
  const source = 'export function render(i) { rgb(time(1),0,0) }'
  const run = runtime(emitPatternWrappers(source, pixelCount, ['slow-mo']).code, 'precise')
  run.seedClock(16384 - 1 / scale)
  run.frame(0.75)
  expect(run.read(clockName)).toBe(16384 - 1 / scale)
  run.frame(32767.75)
  expect(run.read(clockName)).toBe(32767 / scale)
})
