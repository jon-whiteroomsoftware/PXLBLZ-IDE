import type { ControllerProfile, GlobalTransform } from './controllerProfile'

export const ADOPTION_SOURCE = 'export function sliderSpeed(v) {}\nexport function render(i) { hsv(i / pixelCount, 0.8, 0.3) }'
export const ADOPTION_PATTERN_ID = 'legacy-pin-pattern'
export const ADOPTION_PIXEL_COUNT = 64
export const ADOPTION_CASES = ['unused', 'brightness', 'slow-mo', 'dreamy', 'binding', 'wrapper-and-binding'] as const
export type AdoptionCase = typeof ADOPTION_CASES[number]

/** Synthetic pre-#1299 input data. Keep the old name on the wire for the adoption flow. */
export function prePinLabelProfile(kind: AdoptionCase) {
  const input = { id: 'dial', name: 'Old dial name', pin: 34, signal: 'analog' as const, smoothing: 0.37, fallback: 0.61, invert: true }
  const spare = { ...input, id: 'spare', name: 'Old spare name', pin: 36 }
  const globalTransforms: GlobalTransform[] = kind === 'brightness'
    ? [{ id: 'brightness', type: 'hardware-brightness', enabled: true, inputId: input.id, mixinId: 'builtin:hardware-brightness', mode: 'multiply-output' }]
    : kind === 'slow-mo' || kind === 'dreamy' || kind === 'wrapper-and-binding'
      ? [{ id: 'timing', type: kind === 'dreamy' ? 'dreamy' : 'slow-mo', enabled: true, inputId: input.id }]
      : []
  const patternBindings: ControllerProfile['patternBindings'] = kind === 'binding' || kind === 'wrapper-and-binding'
    ? [{ id: 'override', patternId: ADOPTION_PATTERN_ID, inputId: input.id, target: { kind: 'call-exported-slider', name: 'sliderSpeed' } }]
    : []
  return {
    id: 'legacy-inputs-1299',
    name: 'Legacy inputs fixture',
    deviceId: 'pixelblaze_pb32_665544332211',
    lastSeenIp: '192.168.8.224',
    lastKnownPixelCount: ADOPTION_PIXEL_COUNT,
    board: { kind: 'pixelblaze-v3-standard' as const },
    inputs: [input, spare],
    globalTransforms,
    patternBindings,
    updatedAt: 1,
  }
}
