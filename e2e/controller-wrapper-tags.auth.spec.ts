import { mkdir } from 'node:fs/promises'
import type { Locator, Page } from '@playwright/test'
import { artifactHash, stripPxlblzBanner } from '../src/engine/artifactStamp'
import type { ControllerProfile } from '../src/engine/controllerProfile'
import { controllerProfileArtifactSignature, controllerProfilePassRecipe } from '../src/engine/controllerProfilePassRecipe'
import type { ControllerPushRecord, ControllerPushRecords } from '../src/engine/controllerPushRecord'
import { formatWrapperSkipReason, savedRowDomId } from '../src/engine/controllerWrapperTags'
import { bundleWithPasses } from '../src/engine/passEngine'
import { decodePbp, encodePbp } from '../src/engine/pbpEncode'
import { expect, test } from './fixtures/authenticated'
import { fakeControllerMutations } from './fixtures/controllerBulkSelect'
import { installFakeControllerHelper } from './fixtures/fakeControllerHelper'

// #1302: saved-group pills and row differences against persisted push
// receipts and the saved program source on the fake Controller transport.
const ip = '192.168.8.231'
const pixelCount = 64
const speedControl = 'sliderSpeedForTheEntireInstallationAcrossTheLongestMappedSegment'
const profile: ControllerProfile = {
  id: 'wrapper-tags-1277',
  name: 'Tags test Controller',
  deviceId: 'pixelblaze_pb32_775544332211',
  lastSeenIp: ip,
  lastKnownPixelCount: pixelCount,
  board: { kind: 'pixelblaze-v3-standard' },
  inputs: [
    { id: 'speed-knob', name: 'Speed knob', pin: 36, signal: 'analog', smoothing: 0, fallback: 0, invert: false },
    { id: 'dimmer', name: 'Dimmer', pin: 39, signal: 'analog', smoothing: 0, fallback: 0, invert: false },
  ],
  globalTransforms: [
    { id: 'power-cap', mixinId: 'builtin:power-cap', type: 'power-cap', enabled: true, mode: 'direct', maxDuty: 0.25 },
    { id: 'brightness', mixinId: 'builtin:hardware-brightness', type: 'hardware-brightness', enabled: true, inputId: 'dimmer', mode: 'multiply-output' },
  ],
  patternBindings: [
    { id: 'speed-binding', patternId: 'tags-fits', inputId: 'speed-knob', target: { kind: 'call-exported-slider', name: speedControl } },
  ],
  updatedAt: 1,
}
type Fixture = { id: string; name: string; binding: string | null; source: string; studio: boolean; record?: Partial<ControllerPushRecord> | null }
const render = 'export function render(i) { rgb(0.9, i/pixelCount, 0.2) }'
const showSource = bundleWithPasses(render, {}, controllerProfilePassRecipe(profile, render, 'show:tags-show', pixelCount)).code
const fixtures: Fixture[] = [
  { id: 'pxbTagsFits000001', name: 'Fits', binding: 'tags-fits', studio: true, source: `export function ${speedControl}(v) {}\n${render}` },
  { id: 'pxbTagsMemory0001', name: 'Memory heavy', binding: 'tags-memory', studio: true, source: `var large = array(9700)\nexport function render(i) { rgb(0, 0, large[0]) }` },
  { id: 'pxbTagsNameTaken1', name: 'Name taken', binding: 'tags-name', studio: true, source: `export function sliderSlowMo(v) {}\n${render}` },
  { id: 'pxbTagsShow000001', name: 'Fixture Show', binding: 'show:tags-show', studio: false, source: showSource, record: {
    transforms: ['power-cap', 'hardware-brightness'],
    wrapperOutcome: { applied: ['slow-mo'], skipped: { dreamy: { reason: 'control-name-taken', message: 'stray' } } },
    wrapperProgramId: 'pxbTagsShow000001',
  } },
  { id: 'pxbTagsAbsent0001', name: 'Absent outcome', binding: 'tags-absent', studio: false, source: render, record: {} },
  { id: 'pxbTagsEmpty00001', name: 'Empty outcome', binding: 'tags-empty', studio: false, source: render, record: {
    wrapperOutcome: { applied: [], skipped: {} }, wrapperProgramId: 'pxbTagsEmpty00001',
  } },
  { id: 'pxbTagsForeign001', name: 'Foreign', binding: null, studio: false, source: render },
]
const owned = fixtures.filter((fixture) => fixture.binding)

async function seed(page: Page, inventory = fixtures, seededProfile = profile, activeProgramId = inventory.at(-1)!.id) {
  const request = page.context().request
  await installFakeControllerHelper(page, {
    address: ip, programs: inventory.map(({ id, name }) => ({ id, name })), activeProgramId,
    deviceName: seededProfile.name, boardType: 'pb32', mac: '11:22:33:44:55:77', pixelCount,
    savedProgramData: Object.fromEntries(inventory.map(({ id, name, source }) => [
      id, Buffer.from(encodePbp({ id, name, sourceCode: source, byteCode: new Uint8Array(8) })).toString('base64'),
    ])),
    trackSavedPrograms: true,
  })
  expect((await request.post('/api/controllers', { data: seededProfile })).ok()).toBe(true)
  for (const { binding, name, source } of inventory.filter((fixture) => fixture.studio)) {
    expect((await request.post('/api/patterns', { data: { id: binding, name, src: source, controls: {}, updatedAt: 1 } })).ok()).toBe(true)
  }
  const managed = inventory.filter((fixture) => fixture.binding)
  const bindings = Object.fromEntries(managed.map(({ id, binding }) => [binding, id]))
  const pushRecords: Record<string, ControllerPushRecord> = Object.fromEntries(managed.filter(({ record }) => record !== null).map(({ binding, name, source, record }) => [binding, {
    name, transforms: [], artifactHash: artifactHash(source), sourceHash: artifactHash(source),
    profileSignature: controllerProfileArtifactSignature(seededProfile, binding, { mapDim: null }),
    stampedAt: '2026-11-26T00:00:00.000Z',
    ...record,
  }]))
  for (const [key, value] of Object.entries({ 'controller-bindings': bindings, 'controller-push-records': pushRecords })) {
    expect((await request.put(`/api/controller-metadata/${key}`, { data: { value: { [ip]: value } } })).ok()).toBe(true)
  }
  await page.goto(`studio/controllers/${seededProfile.id}`)
  await expect(page.getByTestId('controller-saved-programs-pane')).toBeVisible()
  await page.getByRole('button', { name: 'Connect a Controller', exact: true }).click()
  await page.getByRole('textbox', { name: 'Controller IP address' }).fill(ip)
  await page.getByTestId('controller-go').click()
  await expect(page.getByTestId('controller-pill')).toHaveAttribute('data-phase', 'live')
  return pushRecords
}

const savedGroup = (pane: Locator, kind: 'Patterns' | 'Shows') =>
  pane.getByRole('region', { name: new RegExp('^' + kind + ' \\(') })
const groupPills = (pane: Locator, kind: 'Patterns' | 'Shows') =>
  savedGroup(pane, kind).getByRole('list', { name: 'Applied Wrappers' })
const rowTags = (pane: Locator, id: string) =>
  pane.locator('#' + savedRowDomId(id) + ' td').nth(1).locator('> span > span')
const exports = (source: string, name: string) => source.split('export function ' + name).length - 1

const tagFitsColumn = (tag: Locator) => tag.evaluate((element) => {
  const cell = element.closest('td')!.getBoundingClientRect()
  const text = document.createRange()
  text.selectNodeContents(element)
  return [element.getBoundingClientRect(), ...Array.from(text.getClientRects())]
    .every((rect) => rect.left >= cell.left && rect.right <= cell.right)
})

function trackErrors(page: Page) {
  const errors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('pageerror', (error) => errors.push(error.message))
  return errors
}

async function storedReceipts(page: Page) {
  const response = await page.context().request.get('/api/controller-metadata/controller-push-records')
  expect(response.ok()).toBe(true)
  return (await response.json() as { value: ControllerPushRecords }).value[ip]
}

type Relay = {
  holdSaves: () => void
  acknowledgeSave: () => void
  releaseSaves: () => void
  waitingSaveIds: () => string[]
  savedBytes: () => Record<string, string>
  disconnect: () => void
  reconnect: () => void
}

const relay = <K extends keyof Relay>(page: Page, action: K) =>
  page.evaluate((key) => (window as Window & { __fakeControllerReconciliation: Relay })
    .__fakeControllerReconciliation[key](), action) as Promise<ReturnType<Relay[K]>>

const sourceFromBytes = (stored: Record<string, string>, id: string) =>
  stripPxlblzBanner(decodePbp(Buffer.from(stored[id], 'base64'))!.sourceCode)

async function saveProof(surface: Page | Locator, name: string) {
  const directory = process.env.PXLBLZ_1302_PROOF_DIR
  if (!directory) return
  await mkdir(directory, { recursive: true })
  await surface.screenshot({ path: directory + '/1302-' + name + '.png', animations: 'disabled' })
}

test('Saved-group Wrapper pills and differences agree with saved records and sources (#1302)', async ({ page }) => {
  const consoleErrors = trackErrors(page)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await seed(page)

  await page.evaluate(async (profileId) => {
    const storePath = new URL('/PXLBLZ-IDE/src/store/controllerProfileStore.ts', location.origin).href
    const { useControllerProfileStore } = await import(/* @vite-ignore */ storePath) as typeof import('../src/store/controllerProfileStore')
    await useControllerProfileStore.getState().setWrapperEnabled(profileId, 'slow-mo', true)
    await useControllerProfileStore.getState().setWrapperEnabled(profileId, 'dreamy', true)
    const path = new URL('/PXLBLZ-IDE/src/store/controllerStore.ts', location.origin).href
    const { useControllerStore } = await import(/* @vite-ignore */ path) as typeof import('../src/store/controllerStore')
    await useControllerStore.getState().reconcileControllerProfile(profileId)
  }, profile.id)

  const pane = page.getByTestId('controller-saved-programs-pane')
  const labels = (id: string) => expect.poll(() => rowTags(pane, id)
    .evaluateAll((tags) => tags.map((tag) => tag.firstChild?.textContent)))
  await labels('pxbTagsFits000001').toEqual(['IO36 → ' + speedControl])
  await labels('pxbTagsMemory0001').toEqual(['dreamy skipped'])
  await labels('pxbTagsNameTaken1').toEqual(['slow-mo skipped'])
  for (const id of ['pxbTagsAbsent0001', 'pxbTagsEmpty00001', 'pxbTagsShow000001']) await labels(id).toEqual([])
  await expect(groupPills(pane, 'Patterns').getByRole('listitem')).toHaveText(['slow-mo', 'dreamy', 'bright', 'power'])
  await expect(groupPills(pane, 'Shows').getByRole('listitem')).toHaveText(['bright', 'power'])

  const stored = await storedReceipts(page)
  const bytes = await relay(page, 'savedBytes')
  for (const { id, binding, source, studio } of owned) {
    if (!studio && !binding?.startsWith('show:')) continue
    const receipt = stored[binding!]
    expect(receipt.wrapperProgramId).toBe(id)
    const saved = sourceFromBytes(bytes, id)
    expect(receipt.artifactHash).toBe(artifactHash(saved))
    for (const [wrapper, control] of [['slow-mo', 'sliderSlowMo'], ['dreamy', 'sliderDreamy']] as const) {
      const applied = studio && receipt.wrapperOutcome!.applied.includes(wrapper)
      expect(exports(saved, control) - exports(source, control), id + ' ' + wrapper).toBe(applied ? 1 : 0)
    }
    expect(saved.includes('__px_hardwareBrightnessRgb')).toBe(receipt.transforms.includes('hardware-brightness'))
    expect(saved.includes('__px_powerDuty')).toBe(receipt.transforms.includes('power-cap'))
  }
  expect(sourceFromBytes(bytes, 'pxbTagsForeign001')).toBe(render)
  const memoryReason = formatWrapperSkipReason(stored['tags-memory'].wrapperOutcome!.skipped.dreamy!)
  const structuralReason = formatWrapperSkipReason(stored['tags-name'].wrapperOutcome!.skipped['slow-mo']!)
  expect(memoryReason).toMatch(/^Skipped: not enough memory\. Needs [\d,]+ array words, [\d,]+ free\.$/)
  expect(structuralReason).toBe("Skipped: this Pattern's code can't take a Wrapper.")
  const boundSource = sourceFromBytes(bytes, 'pxbTagsFits000001')
  expect(boundSource).toContain('analogRead(36)')
  expect(boundSource).toContain(speedControl + '(speedKnobValue)')

  for (const width of [1440, 641]) {
    await page.setViewportSize({ width, height: 1000 })
    await saveProof(page, width + '-differences')
    for (const [id, wrapper, reason] of [
      ['pxbTagsMemory0001', 'dreamy', memoryReason], ['pxbTagsNameTaken1', 'slow-mo', structuralReason],
    ]) {
      const tag = rowTags(pane, id).filter({ has: page.getByRole('tooltip', { includeHidden: true }) })
      const tooltip = tag.getByRole('tooltip', { includeHidden: true })
      await expect(tag).toHaveAttribute('data-skipped-wrapper', wrapper)
      await expect(tag).toHaveAttribute('tabindex', '0')
      await expect(tag).toHaveAccessibleDescription(reason)
      await expect(tooltip).toBeHidden()
      await expect.poll(() => tagFitsColumn(tag), { message: wrapper + ' skipped fits its column at ' + width }).toBe(true)
      await tag.hover()
      await expect(tooltip).toBeVisible()
      await expect(tooltip).toHaveText(reason)
      const paneBox = (await pane.boundingBox())!
      const tipBox = (await tooltip.boundingBox())!
      expect(tipBox.x).toBeGreaterThanOrEqual(paneBox.x)
      expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width)
      if (wrapper === 'slow-mo') await saveProof(page, width + '-skip-hover')
      await page.keyboard.press('Escape')
      await expect(tooltip).toBeHidden()
      await page.mouse.move(0, 0)
      await tag.focus()
      await expect(tooltip).toBeVisible()
      await expect(tooltip).toHaveText(reason)
      if (wrapper === 'slow-mo') await saveProof(page, width + '-skip-focus')
      await page.keyboard.press('Escape')
      await expect(tooltip).toBeHidden()
      await expect(tag).toBeFocused()
      await tag.blur()
    }
  }
  await page.setViewportSize({ width: 420, height: 1000 })
  await pane.scrollIntoViewIfNeeded()
  await expect(groupPills(pane, 'Patterns')).toBeInViewport()
  for (const id of ['pxbTagsMemory0001', 'pxbTagsNameTaken1']) {
    await expect.poll(() => tagFitsColumn(rowTags(pane, id))).toBe(true)
  }
  await pane.getByRole('button', { name: 'Run Fits on the Controller' }).focus()
  await saveProof(page, '420-differences')
  expect(consoleErrors).toEqual([])
})

test('Nine saved Patterns share three pills and have no row tags (#1302)', async ({ page }) => {
  const errors = trackErrors(page)
  const names = ['Color twinkle bounce', 'Construction Chase (Classic)', 'Construction Chase 2',
    'Highway Patrol', 'Lowrider', 'Pinball Machine', 'Slow color shift', 'Spin cycle', 'Submarine Sonar']
  const inventory = names.map((name, i): Fixture => ({
    id: `pxbTagsNine00000${i}`, name, binding: `tags-nine-${i}`, studio: true, source: render,
  }))
  await page.setViewportSize({ width: 1440, height: 1000 })
  const seededProfile: ControllerProfile = {
    ...profile,
    patternBindings: [],
    globalTransforms: [
      { id: 'slow', type: 'slow-mo', enabled: true },
      { id: 'dream', type: 'dreamy', enabled: true },
      profile.globalTransforms[1],
    ],
  }
  await seed(page, inventory, seededProfile)
  const pane = page.getByTestId('controller-saved-programs-pane')
  await expect(pane.getByText('9 of 9 up to date', { exact: true })).toBeVisible()
  await expect(groupPills(pane, 'Patterns').getByRole('listitem')).toHaveText(['slow-mo', 'dreamy', 'bright'])
  await expect(groupPills(pane, 'Shows')).toHaveCount(0)
  const receipts = await storedReceipts(page)
  const bytes = await relay(page, 'savedBytes')
  for (const { id, binding } of inventory) {
    await expect(rowTags(pane, id)).toHaveCount(0)
    const receipt = receipts[binding!]
    const source = sourceFromBytes(bytes, id)
    expect(receipt.wrapperProgramId).toBe(id)
    expect(receipt.wrapperOutcome?.applied).toEqual(['slow-mo', 'dreamy'])
    expect(receipt.transforms).toEqual(['slow-mo', 'dreamy', 'hardware-brightness'])
    expect(source).toContain('export function sliderSlowMo')
    expect(source).toContain('export function sliderDreamy')
    expect(source).toContain('__px_hardwareBrightnessRgb')
  }
  for (const width of [1440, 641]) {
    await page.setViewportSize({ width, height: 1000 })
    await saveProof(page, width + '-at-rest')
  }
  expect(errors).toEqual([])
})

test('Slow-mo pill follows held Saves, including removal after an offline switch (#1302)', async ({ page }) => {
  const errors = trackErrors(page)
  const inventory: Fixture[] = [
    { id: 'pxbTagsFirst00001', name: 'Aurora', binding: 'tags-first', studio: true, source: render },
    { id: 'pxbTagsSecond0001', name: 'Lowrider', binding: 'tags-second', studio: true, source: render },
  ]
  await page.setViewportSize({ width: 1440, height: 1000 })
  await seed(page, inventory, { ...profile, globalTransforms: [], patternBindings: [] })
  const pane = page.getByTestId('controller-saved-programs-pane')
  const slow = page.getByRole('radiogroup', { name: 'Slow-mo', exact: true })
  const pills = groupPills(pane, 'Patterns')
  const slowPill = pills.getByRole('listitem')
  const patterns = pane.getByRole('table', { name: 'Patterns', exact: true })
  const current = patterns.locator('[aria-label^="Current:"]')
  const assertEvidence = async (expectedCount: number) => {
    const receipts = await storedReceipts(page)
    const bytes = await relay(page, 'savedBytes')
    let appliedCount = 0
    for (const { id, binding } of inventory) {
      await expect(rowTags(pane, id)).toHaveCount(0)
      const record = receipts[binding!]
      const applied = record.wrapperProgramId === id && record.wrapperOutcome?.applied.includes('slow-mo') === true
      if (applied) appliedCount++
      expect(exports(sourceFromBytes(bytes, id), 'sliderSlowMo')).toBe(applied ? 1 : 0)
    }
    expect(appliedCount).toBe(expectedCount)
  }
  const capture = async (name: string) => {
    for (const width of [1440, 641]) {
      await page.setViewportSize({ width, height: 1000 })
      await saveProof(page, width + '-' + name)
    }
  }
  await expect(current).toHaveCount(2)
  await expect(pills).toHaveCount(0)
  await assertEvidence(0)

  await relay(page, 'holdSaves')
  await slow.getByRole('radio', { name: 'Slider', exact: true }).check()
  await expect.poll(() => relay(page, 'waitingSaveIds')).toHaveLength(1)
  await expect(pills).toHaveCount(0)
  await assertEvidence(0)
  const [firstEnable] = await relay(page, 'waitingSaveIds')
  await relay(page, 'acknowledgeSave')
  await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual(
    inventory.filter(({ id }) => id !== firstEnable).map(({ id }) => id),
  )
  await expect(slowPill).toHaveText('slow-mo')
  await expect(current).toHaveCount(1)
  await assertEvidence(1)
  await capture('rewriting')

  await relay(page, 'releaseSaves')
  await expect(current).toHaveCount(2)
  await assertEvidence(2)
  const confirmed = await relay(page, 'savedBytes')
  await relay(page, 'disconnect')
  await expect(patterns).toHaveCount(0)
  await expect(slowPill).toHaveText('slow-mo')
  await slow.getByRole('radio', { name: 'Off', exact: true }).check()
  await expect(slowPill).toHaveText('slow-mo, being removed')
  expect(await slowPill.ariaSnapshot()).toContain('being removed')
  expect(await relay(page, 'savedBytes')).toEqual(confirmed)
  await saveProof(page, '641-offline-removal')

  await relay(page, 'holdSaves')
  await relay(page, 'reconnect')
  await expect.poll(() => relay(page, 'waitingSaveIds')).toHaveLength(1)
  await expect(slowPill).toHaveText('slow-mo, being removed')
  await assertEvidence(2)
  const [firstDisable] = await relay(page, 'waitingSaveIds')
  await relay(page, 'acknowledgeSave')
  await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual(
    inventory.filter(({ id }) => id !== firstDisable).map(({ id }) => id),
  )
  await expect(slowPill).toHaveText('slow-mo, being removed')
  await expect(current).toHaveCount(1)
  await assertEvidence(1)
  await capture('removing')

  await relay(page, 'releaseSaves')
  await expect(current).toHaveCount(2)
  await expect(pills).toHaveCount(0)
  await assertEvidence(0)
  await capture('no-wrappers')
  expect(errors).toEqual([])
})

test('Saved Patterns picker describes applied Wrappers by saved program ID (#1280)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const name = 'Same-named Pattern with a long display name'
  const firstId = 'pxbPickSame00001'
  const secondId = 'pxbPickSame00002'
  const showId = 'pxbPickShow00001'
  const inventory: Fixture[] = [
    { id: firstId, name, binding: 'picker-first', source: render, studio: false, record: {
      wrapperProgramId: firstId,
      wrapperOutcome: { applied: ['slow-mo'], skipped: { dreamy: { reason: 'array-budget', message: 'Fixture skip' } } },
    } },
    { id: secondId, name, binding: 'picker-second', source: render, studio: false, record: {
      wrapperProgramId: secondId,
      wrapperOutcome: { applied: ['dreamy'], skipped: {} },
    } },
    { id: showId, name: 'Fixture Show', binding: 'show:picker-show', source: render, studio: false, record: {
      transforms: ['power-cap', 'hardware-brightness'],
      wrapperProgramId: showId,
      wrapperOutcome: { applied: ['slow-mo'], skipped: {} },
    } },
    { id: 'pxbPickNone00001', name: 'No saved receipt', binding: 'picker-none', source: render, studio: false, record: null },
    { id: 'pxbPickOther0001', name: 'Other Pattern', binding: null, source: render, studio: false },
  ]
  const records = await seed(page, inventory, { ...profile, globalTransforms: [], patternBindings: [] })
  await page.getByTestId('controller-pill').click()
  const trigger = page.getByRole('button', { name: 'Saved Patterns', exact: true })
  await expect(trigger).toBeEnabled()
  await trigger.click()

  const menu = page.getByRole('listbox', { name: 'Saved Patterns', exact: true })
  const option = (id: string) => menu.getByRole('option').and(menu.locator(`[title$=" · ${id}"]`))
  const first = option(firstId)
  const second = option(secondId)
  const show = option(showId)
  const unrecorded = option('pxbPickNone00001')
  const other = option('pxbPickOther0001')
  await expect(menu.getByText('Saved PXLBLZ Patterns')).toBeVisible()
  await expect(first).toHaveAccessibleDescription('slow-mo')
  await expect(first).toHaveAccessibleName(name)
  await expect(first.getByText('slow-mo', { exact: true })).toBeVisible()
  await expect(first.getByText('dreamy', { exact: true })).toHaveCount(0)
  await expect(first.getByRole('tooltip', { includeHidden: true })).toHaveCount(0)
  await expect(second).toHaveAccessibleName(name)
  await expect(second).toHaveAccessibleDescription('dreamy')
  await expect(second.getByText('dreamy', { exact: true })).toBeVisible()
  await expect(show).toHaveAccessibleName('Fixture Show')
  await expect(show).toHaveAccessibleDescription('power bright')
  await expect(show.getByText('power', { exact: true })).toBeVisible()
  await expect(show.getByText('bright', { exact: true })).toBeVisible()
  await expect(show.getByText('slow-mo', { exact: true })).toHaveCount(0)
  await expect(unrecorded).toHaveText('No saved receipt')
  await expect(other).toHaveText('Other Pattern')

  const proofDir = process.env.PXLBLZ_UI_PROOF_DIR
  if (proofDir) await mkdir(proofDir, { recursive: true })
  const capture = (name: string) => page.screenshot({
    path: proofDir ? `${proofDir}/${name}.png` : testInfo.outputPath(`${name}.png`),
  })
  await capture('1280-picker-wrapper-pills-1440')

  await other.focus()
  await page.keyboard.press('Home')
  await expect(show).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(first).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(second).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expect(trigger).toBeFocused()

  const refreshed = {
    ...records,
    'picker-first': { ...records['picker-first'], wrapperOutcome: { applied: ['slow-mo', 'dreamy'], skipped: {} } },
  }
  const response = await page.context().request.put('/api/controller-metadata/controller-push-records', {
    data: { value: { [ip]: refreshed } },
  })
  expect(response.ok()).toBe(true)
  await trigger.press('Enter')
  await expect(first).toHaveAccessibleDescription('slow-mo dreamy')
  await expect(second).toHaveAccessibleDescription('dreamy')
  await expect(second).toHaveAttribute('aria-selected', 'true')
  await expect(second).toBeFocused()
  await capture('1280-picker-wrapper-pills-1440-refreshed')
})

test('Long saved binding labels fit inside the Profile column (#1277)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await seed(page)

  const pane = page.getByTestId('controller-saved-programs-pane')
  const row = pane.locator(`#${savedRowDomId('pxbTagsFits000001')}`)
  const profileCell = row.getByRole('cell').nth(1)
  const tag = profileCell.getByText(`IO36 → ${speedControl}`, { exact: true })
  const status = row.getByRole('cell').nth(2).locator('[aria-label]')
  const run = row.getByRole('button', { name: 'Run Fits on the Controller' })
  const remove = row.getByRole('button', { name: 'Delete Fits from the Controller' })
  const proofDir = process.env.PXLBLZ_UI_PROOF_DIR

  for (const width of [1440, 641, 420]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(tag).toBeVisible()
    await expect.poll(() => tagFitsColumn(tag), { message: `Binding tag and its text fit inside the Profile cell at ${width}px` }).toBe(true)
    await expect(status).toBeVisible()
    await run.click({ trial: true })
    await remove.click({ trial: true })
    if (proofDir) {
      await mkdir(proofDir, { recursive: true })
      await page.mouse.move(0, 0)
      await page.screenshot({ path: `${proofDir}/1277a1-corrective-tags-${width}.png` })
    }
  }
})

test('Saved Patterns and Shows fill the pane and keep distinct Wrapper summaries (#1286, #1302)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const inventory = fixtures.map((fixture) => fixture.id === 'pxbTagsFits000001' ? {
    ...fixture,
    record: { wrapperOutcome: { applied: ['slow-mo', 'dreamy'], skipped: {} }, wrapperProgramId: fixture.id },
  } satisfies Fixture : fixture)
  await seed(page, inventory)

  const pane = page.getByTestId('controller-saved-programs-pane')
  for (const width of [1440, 641]) {
    await page.setViewportSize({ width, height: 900 })
    for (const { tableName, rowName, labels } of [
      { tableName: 'Patterns', rowName: 'Fits', labels: ['slow-mo', 'dreamy'] },
      { tableName: 'Shows', rowName: 'Fixture Show', labels: ['bright', 'power'] },
    ] as const) {
      const table = pane.getByRole('table', { name: tableName, exact: true })
      const row = table.getByRole('row').filter({ has: page.getByText(rowName, { exact: true }) })
      const profileCell = row.getByRole('cell').nth(1)
      const pills = groupPills(pane, tableName).getByRole('listitem')
      await expect.poll(() => pills.locator('> span:first-child').allTextContents()).toEqual(labels)
      await expect(profileCell).toHaveText(tableName === 'Patterns' ? 'IO36 → ' + speedControl : '')
      const [first, second] = await pills.evaluateAll((items) => items.map((item) => {
        const { top, left, right } = item.getBoundingClientRect()
        return { top, left, right }
      }))
      expect(Math.abs(first.top - second.top)).toBeLessThanOrEqual(1)
      expect(second.left).toBeGreaterThan(first.right)

      const geometry = await row.evaluate((element) => {
        const table = element.closest('table')!
        const pane = table.closest<HTMLElement>('[data-testid="controller-saved-programs-pane"]')!
        const paneBounds = pane.getBoundingClientRect()
        const content = getComputedStyle(table.parentElement!.parentElement!)
        const tableBounds = table.getBoundingClientRect()
        const [, profile, status, actions] = Array.from(element.children, (cell) => cell.getBoundingClientRect())
        const tags = Array.from(element.children[1].querySelectorAll(':scope > span > span'), (tag) => {
          const { left, right, top } = tag.getBoundingClientRect()
          return { left, right, top }
        })
        return {
          leftGap: tableBounds.left - (paneBounds.left + parseFloat(content.paddingLeft)),
          rightGap: paneBounds.left + pane.clientWidth - parseFloat(content.paddingRight) - tableBounds.right,
          tagsInsideProfile: tags.every((tag) => tag.left >= profile.left && tag.right <= profile.right),
          tagsClearOfControls: tags.every((tag) => tag.right <= status.left && tag.right <= actions.left),
          horizontalOverflow: Math.max(
            pane.scrollWidth - pane.clientWidth,
            document.documentElement.scrollWidth - window.innerWidth,
          ),
        }
      })
      const description = `${tableName} at ${width}px`
      expect(Math.abs(geometry.leftGap), description).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.rightGap), description).toBeLessThanOrEqual(1)
      expect(geometry.tagsInsideProfile, description).toBe(true)
      expect(geometry.tagsClearOfControls, description).toBe(true)
      expect(geometry.horizontalOverflow, description).toBeLessThanOrEqual(1)
    }
  }
})

test('Saved by PXLBLZ groups share selection across Patterns and Shows (#1277)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const running = 'pxbTagsMemory0001'
  await seed(page, fixtures, profile, running)

  const pane = page.getByTestId('controller-saved-programs-pane')
  const patterns = pane.getByRole('table', { name: 'Patterns', exact: true })
  const shows = pane.getByRole('table', { name: 'Shows', exact: true })
  const other = pane.getByRole('table', { name: 'Other Patterns', exact: true })
  const proofDir = process.env.PXLBLZ_1277A2_UI_PROOF_DIR
  for (const width of [1440, 641]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(pane.getByRole('heading')).toHaveText(['Saved by PXLBLZ (6)', 'Patterns (5)', 'Shows (1)', 'Other Patterns (1)'])
    await expect(pane.getByText('3 of 3 up to date', { exact: true })).toBeVisible()
    await expect(patterns.getByRole('row')).toHaveCount(6)
    await expect(shows.getByRole('row')).toHaveCount(2)
    await expect(other.getByRole('row')).toHaveCount(2)
    expect(await pane.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    if (proofDir) {
      await mkdir(proofDir, { recursive: true })
      await page.screenshot({ path: `${proofDir}/1277a2-saved-groups-${width}-rest.png`, animations: 'disabled' })
    }
  }
  for (const { id, binding } of owned) {
    const group = binding?.startsWith('show:') ? shows : patterns
    await expect(group.locator(`#${savedRowDomId(id)}`)).toHaveCount(1)
  }
  await expect(other.getByText('Foreign', { exact: true })).toBeVisible()
  await expect(shows.getByText('Source Show unavailable', { exact: true })).toBeVisible()

  const selectSaved = pane.getByRole('button', { name: 'Select Saved PXLBLZ Patterns' })
  const selectOther = pane.getByRole('button', { name: 'Select Other Patterns' })
  await selectSaved.click()
  const allSaved = pane.getByRole('checkbox', { name: 'Select all Saved PXLBLZ Patterns' })
  await expect(allSaved).toHaveCount(1)
  await expect(patterns.getByRole('checkbox', { name: 'Select Memory heavy' })).toBeDisabled()
  await patterns.getByRole('checkbox', { name: 'Select Fits' }).check()
  await expect(allSaved).toHaveJSProperty('indeterminate', true)
  const writes = await fakeControllerMutations(page)

  await allSaved.check()
  await expect(allSaved).toHaveJSProperty('indeterminate', false)
  await expect(pane.getByRole('status')).toHaveText('5 of 6 selected')
  for (const { id, name, binding } of owned) {
    const group = binding?.startsWith('show:') ? shows : patterns
    const checkbox = group.getByRole('checkbox', { name: `Select ${name}`, exact: true })
    if (id === running) await expect(checkbox).not.toBeChecked()
    else await expect(checkbox).toBeChecked()
  }
  await expect(other.getByRole('checkbox')).toHaveCount(0)

  await pane.getByRole('button', { name: 'Delete', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByRole('listitem')).toHaveCount(5)
  const confirmedNames = await dialog.getByRole('listitem').allTextContents()
  expect(confirmedNames.sort()).toEqual(owned.filter(({ id }) => id !== running).map(({ name }) => name).sort())
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(await fakeControllerMutations(page)).toEqual(writes)
  await selectOther.click()
  await expect(pane.getByRole('status')).toHaveText('0 of 1 selected')
  await selectSaved.click()
  await expect(pane.getByRole('status')).toHaveText('0 of 6 selected')
})
