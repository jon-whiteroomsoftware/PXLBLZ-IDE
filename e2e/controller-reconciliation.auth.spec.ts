import { readFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Locator, Page } from '@playwright/test'
import { artifactHash, stampArtifact, stripPxlblzBanner } from '../src/engine/artifactStamp'
import type { ControllerProfile } from '../src/engine/controllerProfile'
import type { ControllerPushRecords } from '../src/engine/controllerPushRecord'
import { ADOPTION_PATTERN_ID, ADOPTION_PIXEL_COUNT, ADOPTION_SOURCE, prePinLabelProfile } from '../src/engine/controllerInputAdoptionProfiles'
import { PRE_PIN_LABEL_DELIVERY } from '../src/engine/controllerInputAdoptionTestFixture'
import { controllerProfileArtifactSignature, controllerProfilePassRecipe } from '../src/engine/controllerProfilePassRecipe'
import { formatWrapperSkipReason, savedRowDomId } from '../src/engine/controllerWrapperTags'
import { decodePbp, encodePbp } from '../src/engine/pbpEncode'
import { parseEpe } from '../src/engine/epeImport'
import { bundleWithPasses } from '../src/engine/passEngine'
import { createShowWithOutputContract } from '../src/engine/showModel'
import { createPortableShowOutputContract } from '../src/engine/showOutputContract'
import { expect, test } from './fixtures/authenticated'
import { installFakeControllerHelper } from './fixtures/fakeControllerHelper'
import { seedShowV2 } from './support/showBackingRecords'

const proofStorageState = process.env.PXLBLZ_RECONCILIATION_STORAGE_STATE
if (proofStorageState) test.use({ storageState: proofStorageState })

const ip = '192.168.8.224'
const profile: ControllerProfile = {
  id: 'rewrites-1274',
  name: 'Studio test Controller',
  deviceId: 'pixelblaze_pb32_665544332211',
  lastSeenIp: ip,
  board: { kind: 'pixelblaze-v3-standard' },
  inputs: [],
  globalTransforms: [{ id: 'power-cap', mixinId: 'builtin:power-cap', type: 'power-cap', enabled: false, mode: 'direct', maxDuty: 0.25 }],
  patternBindings: [],
  updatedAt: 1,
}
const programs = [
  { id: 'pxbManagedAurora1', name: 'Aurora', binding: 'rewrite-aurora', source: 'export function render(i) { rgb(0.9, i/pixelCount, 0.2) }' },
  { id: 'pxbManagedEmbers2', name: 'Embers', binding: 'rewrite-embers', source: 'export function render(i) { rgb(i/pixelCount, 0.3, 0.1) }' },
  { id: 'pxbMissingSource1', name: 'Missing source', binding: 'rewrite-missing', source: 'export function render(i) { rgb(0.7, 0.9, 0.1) }' },
  { id: 'pxbForeignPattern', name: 'Other Pattern', binding: null, source: 'export function render(i) { rgb(0.1, 0.9, 0.8) }' },
]
const managed = programs.slice(0, 2)
const progressPrograms = Array.from({ length: 9 }, (_, index) => ({
  id: `pxbProgressSave0${index + 1}`, name: `Progress Pattern ${index + 1}`, binding: `progress-${index + 1}`,
  source: 'export function render(i) { rgb(0.9, i/pixelCount, 0.2) }',
}))
const [first, second] = managed.map(({ id }) => id)
const programIds = programs.map(({ id }) => id)
const savedProgramData = Object.fromEntries(programs.map(({ id, name, source }) => [
  id, Buffer.from(encodePbp({ id, name, sourceCode: source, byteCode: new Uint8Array(8) })).toString('base64'),
]))

interface RelayControls {
  holdSaves: () => void
  acknowledgeSave: () => void
  releaseSaves: () => void
  waitingSaveIds: () => string[]
  savedBytes: () => Record<string, string>
  savedControls: () => Record<string, Record<string, number>>
  controlWrites: () => Array<{ programId: string; values: Record<string, number>; save: boolean }>
  disconnect: () => void
  reconnect: () => void
  dropProgramLists: () => void
  rejectCompiles: () => void
}

function relay<K extends keyof RelayControls>(page: Page, action: K): Promise<ReturnType<RelayControls[K]>> {
  return page.evaluate((name) => {
    const { __fakeControllerReconciliation: controls } = window as unknown as { __fakeControllerReconciliation: RelayControls }
    return controls[name]() as ReturnType<RelayControls[K]>
  }, action)
}

async function seed(page: Page, seedProfile = profile, fixturePrograms = programs, pixelCount = 64) {
  const request = page.context().request
  const data = Object.fromEntries(fixturePrograms.map(({ id, name, source }) => [
    id, Buffer.from(encodePbp({ id, name, sourceCode: source, byteCode: new Uint8Array(8) })).toString('base64'),
  ]))
  await installFakeControllerHelper(page, {
    address: ip, programs: fixturePrograms, activeProgramId: programs[3].id, deviceName: profile.name,
    boardType: 'pb32', mac: '11:22:33:44:55:66', pixelCount,
    savedProgramData: data, trackSavedPrograms: true,
  })
  expect((await request.post('/api/controllers', { data: seedProfile })).ok()).toBe(true)
  for (const { binding, name, source } of fixturePrograms.filter(({ binding, id }) =>
    binding && !binding.startsWith('show:') && id !== programs[2].id,
  )) {
    expect((await request.post('/api/patterns', {
      data: { id: binding, name, src: source, controls: {}, updatedAt: 1 },
    })).ok()).toBe(true)
  }
  const bindings = Object.fromEntries(fixturePrograms.flatMap(({ id, binding }) => binding ? [[binding, id]] : []))
  const pushRecords = Object.fromEntries(fixturePrograms.flatMap(({ binding, name, source }) => binding ? [[binding, {
    name, transforms: [], artifactHash: artifactHash(source), sourceHash: artifactHash(source),
    // A Show fixture starts with placeholder bytes and has to earn its receipt
    // through a Save when the Studio source is available.
    profileSignature: binding.startsWith('show:') ? undefined : controllerProfileArtifactSignature(seedProfile, binding, { mapDim: null }),
    stampedAt: '2026-11-25T00:00:00.000Z',
  }]] : []))
  for (const [key, value] of Object.entries({ 'controller-bindings': bindings, 'controller-push-records': pushRecords })) {
    expect((await request.put(`/api/controller-metadata/${key}`, { data: { value: { [ip]: value } } })).ok()).toBe(true)
  }
  await page.goto(`studio/controllers/${seedProfile.id}`)
  await expect(page.getByTestId('controller-saved-programs-pane')).toBeVisible()
}

function wrapperRadio(scope: Page | Locator, row: string, choice: string) {
  return scope.getByRole('radiogroup', { name: row, exact: true })
    .getByRole('radio', { name: choice, exact: true })
}

async function connectFixture(page: Page) {
  await page.getByRole('button', { name: 'Connect a Controller', exact: true }).click()
  await page.getByRole('textbox', { name: 'Controller IP address' }).fill(ip)
  await page.getByTestId('controller-go').click()
  await expect(page.getByTestId('controller-pill')).toHaveAttribute('data-phase', 'live')
}

test('nine-Pattern refresh progress survives every save and receipt reread (#1297)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 950 })
  await seed(page, { ...profile, id: 'save-progress-1297' }, [...progressPrograms, programs[3]])
  await connectFixture(page)
  const pane = page.getByTestId('controller-saved-programs-pane')
  const settled = '9 of 9 up to date'
  await expect(pane.getByText(settled, { exact: true })).toBeVisible()

  // Hold the rereads after the eighth and ninth receipts. The old count falls
  // to 0 of 1 at the first boundary and the bar vanishes at the second.
  const total = progressPrograms.length
  let receipts = 0
  const rereads = [total - 1, total].map((receipt) => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    return { receipt, pending, release, blocked: false }
  })
  await page.route('**/api/controller-metadata/controller-push-records', async (route) => {
    if (route.request().method() === 'PUT') {
      const response = await route.fetch()
      receipts += 1
      await route.fulfill({ response })
    } else {
      const reread = rereads.find(({ receipt }) => receipt === receipts)
      if (reread) {
        reread.blocked = true
        await reread.pending
      }
      await route.continue()
    }
  })

  await relay(page, 'holdSaves')
  await wrapperRadio(page, 'Power limit', 'On').check()
  await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([progressPrograms[0].id])
  const sampler = await pane.evaluateHandle((element) => {
    const frames: Array<{ text: string; barVisible: boolean }> = []
    let animation = 0
    const sample = () => {
      const bar = element.querySelector('[aria-label="Managed Pattern refresh progress"]')
      const text = element.querySelector('[aria-live="polite"]')?.textContent?.trim() ?? ''
      const barVisible = Boolean(bar?.getClientRects().length && getComputedStyle(bar).visibility === 'visible')
      frames.push({ text, barVisible })
      animation = requestAnimationFrame(sample)
    }
    sample()
    return { frames, stop: () => cancelAnimationFrame(animation) }
  })
  const proof = process.env.PXLBLZ_1297_UI_PROOF_DIR
  try {
    if (proof) {
      await pane.getByText('Updating 0 of 9', { exact: true }).scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${proof}/1297-save-progress-start.png`, animations: 'disabled' })
    }
    for (const [index, program] of progressPrograms.entries()) {
      await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([program.id])
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
      await relay(page, 'acknowledgeSave')
      const reread = rereads.find(({ receipt }) => receipt === index + 1)
      if (reread) {
        await expect.poll(() => reread.blocked).toBe(true)
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        if (proof && index === total - 2) {
          await pane.getByText('Updating 8 of 9', { exact: true }).scrollIntoViewIfNeeded()
          await page.screenshot({ path: `${proof}/1297-save-progress-between.png`, animations: 'disabled' })
        }
        reread.release()
      }
    }
    await expect(pane.getByText(settled, { exact: true })).toBeVisible()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    const frames = await sampler.evaluate(({ frames, stop }) => {
      stop()
      return frames
    })
    const firstSettled = frames.findIndex(({ text }) => text === settled)
    expect(firstSettled).toBeGreaterThan(0)
    const running = frames.slice(0, firstSettled)
    expect([...new Set(running.filter(({ barVisible, text }) => !barVisible || !/^Updating \d+ of 9$/.test(text))
      .map(({ text, barVisible }) => `${barVisible ? 'visible' : 'hidden'}: ${text}`))]).toEqual([])
    const counts = running.map(({ text }) => Number(/^Updating (\d+)/.exec(text)![1]))
    expect(counts).toEqual([...counts].sort((a, b) => a - b))
    expect([...new Set(counts)]).toEqual(Array.from({ length: total + 1 }, (_, index) => index))
  } finally {
    for (const { release } of rereads) release()
    await sampler.dispose()
  }
})

test('retry probe shows stale inventory instead of the completed nine-Pattern plan (#1297)', async ({ page }) => {
  test.setTimeout(50_000)
  await page.setViewportSize({ width: 1440, height: 950 })
  await seed(page, { ...profile, id: 'save-progress-retry-1297' }, [...progressPrograms, programs[3]])
  await connectFixture(page)
  const pane = page.getByTestId('controller-saved-programs-pane')
  const ready = pane.getByText('9 of 9 up to date', { exact: true })
  await expect(ready).toBeVisible()
  await relay(page, 'holdSaves')
  await wrapperRadio(page, 'Power limit', 'On').check()
  await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([progressPrograms[0].id])
  await relay(page, 'releaseSaves')
  await expect(ready).toBeVisible()

  await relay(page, 'dropProgramLists')
  await wrapperRadio(page, 'Power limit', 'Off').check()
  await expect(pane.getByText('Controller not responding', { exact: true })).toBeVisible()
  await expect(pane.getByText(/Retrying in \d+ s/)).toBeVisible()

  await expect(pane.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  const bar = pane.locator('[aria-label="Managed Pattern refresh progress"]')
  await expect(bar).toBeVisible()
  expect(await bar.textContent()).toContain('0 current, 9 to push again')
  await expect(pane.getByText('Updating 0 of 9', { exact: true })).toBeVisible()
  const proof = process.env.PXLBLZ_1297_RETRY_UI_PROOF_DIR
  if (proof) await page.screenshot({ path: `${proof}/1297-retry-progress.png`, animations: 'disabled' })
})

for (const width of [1440, 641]) {
  test(`Controller pill marks refresh attention at ${width}px (#1287)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 950 })
    await seed(page)
    await connectFixture(page)

    const bar = page.getByTestId('controller-bar')
    const dot = bar.getByTestId('controller-pill-dot')
    const attention = bar.getByRole('button', { name: 'Managed Pattern refresh needs attention' })
    const barButtons = bar.getByRole('button')
    const pane = page.getByTestId('controller-saved-programs-pane')
    const current = pane.getByText('2 of 2 up to date', { exact: true })
    const directory = process.env.PXLBLZ_1287_UI_PROOF_DIR

    await expect(current).toBeVisible()
    await expect(dot).toHaveClass(/\bbg-ok\b/)
    await expect(barButtons).toHaveCount(2)

    await relay(page, 'holdSaves')
    await wrapperRadio(page, 'Power limit', 'On').check()
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([first])
    await expect(pane.getByText('Updating 0 of 2', { exact: true })).toBeVisible()
    await expect(dot).toHaveClass(/\bbg-ok\b/)
    await expect(barButtons).toHaveCount(2)
    if (directory) await page.screenshot({ path: `${directory}/1287-${width}-running.png`, animations: 'disabled' })

    await relay(page, 'releaseSaves')
    await expect(current).toBeVisible()
    await relay(page, 'rejectCompiles')
    await wrapperRadio(page, 'Power limit', 'Off').check()
    await expect(pane.getByRole('button', { name: 'Retry failed updates' })).toBeVisible()
    await expect(dot).toHaveClass(/\bbg-ok\b/)
    await expect(barButtons).toHaveCount(3)
    await expect(attention).toBeVisible()
    await expect(attention).toHaveClass(/\bbg-red-400\b/)
    if (directory) await page.screenshot({ path: `${directory}/1287-${width}-attention.png`, animations: 'disabled' })

    await page.getByRole('button', { name: 'Controllers', exact: true }).click()
    await page.getByRole('option', { name: /^Patterns\b/ }).click()
    await expect(page).toHaveURL(/\/studio\/patterns(?:\/|$)/)
    await attention.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/studio/controllers/${profile.id}$`))
    await expect(pane.getByRole('button', { name: 'Retry failed updates' })).toBeVisible()
  })
}

async function profileTestSource(page: Page, id: string) {
  const bytes = (await relay(page, 'savedBytes'))[id]
  const saved = bytes && decodePbp(Buffer.from(bytes, 'base64'))
  if (!saved) throw new Error(`Could not open saved PBP ${id}`)
  return stripPxlblzBanner(saved.sourceCode)
}

for (const width of [1440, 420]) {
  test(`Input chips and bindings round-trip at ${width}px (#1301)`, async ({ page }) => {
    test.setTimeout(60_000)
    const errors: string[] = []
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', (error) => errors.push(error.message))
    const source = 'var level = 0\nexport function sliderSpeed(v) { level = v }\nexport function render(i) { rgb(level, 0.3, 0.1) }'
    const installed = managed.map((program) => ({ ...program, source }))
    await page.setViewportSize({ width, height: 1000 })
    await seed(page, profile, installed)

    const surface = page.getByTestId('controller-profile-page')
    const section = (name: string) => surface.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) })
    const inputs = section('Inputs')
    const bindings = section('Pattern bindings')
    const chip = (pin: number) => inputs.getByRole('button', { name: `IO${pin}`, exact: true })
    const add = inputs.getByRole('button', { name: 'Add input', exact: true })
    const picker = inputs.getByRole('group', { name: 'Pin for the new input' })
    const addBinding = bindings.getByRole('button', { name: 'Add binding' })
    const apiPath = `/api/controllers/${profile.id}`
    const readProfile = async () => {
      const response = await page.context().request.get(apiPath)
      expect(response.ok()).toBe(true)
      const { controller: { updatedAt: _updatedAt, ...stored } } = await response.json() as { controller: ControllerProfile }
      return stored
    }
    let expected = await readProfile()
    const checkProfile = async (changes: Partial<ControllerProfile> = {}) => {
      expected = { ...expected, ...changes }
      await expect.poll(readProfile).toEqual(expected)
    }
    const capture = async (state: string, anchor: Locator) => {
      const directory = process.env.PXLBLZ_1301_UI_PROOF_DIR
      if (directory) {
        await anchor.scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${directory}/1301-${width}-${state}.png`, animations: 'disabled' })
      }
    }
    await expect(add).toBeVisible()
    await expect(addBinding).toHaveCount(0)
    await capture('empty', inputs)
    for (const [index, pin] of [34, 36, 33, 35, 39].entries()) {
      await add.press('Space')
      if (index === 0) {
        await expect(picker.getByRole('button')).toHaveText(['IO33', 'IO34', 'IO35', 'IO36', 'IO39', 'Cancel'])
        await checkProfile()
        await capture('picker', inputs)
      }
      await picker.getByRole('button', { name: `IO${pin}`, exact: true }).click()
      await checkProfile({ inputs: [...expected.inputs, {
        id: `input${index}`, pin, signal: 'analog', smoothing: 0.2, fallback: 0.5, invert: false,
      }] })
    }
    await expect(add).toHaveCount(0)
    await expect(addBinding).toBeDisabled()

    await chip(34).press('Enter')
    await expect(chip(34)).toHaveAttribute('aria-expanded', 'true')
    await chip(36).click()
    await expect(chip(34)).toHaveAttribute('aria-expanded', 'false')
    await expect(inputs.getByRole('combobox', { name: / pin$/ })).toHaveAccessibleName('IO36 pin')
    await chip(34).press('Space')
    const openedPin = inputs.getByRole('combobox', { name: / pin$/ })
    await expect(openedPin).toHaveAccessibleName('IO34 pin')
    await expect(openedPin.getByRole('option')).toHaveText(['IO34'])
    await capture('tuning', inputs)
    const tune = (changes: Partial<ControllerProfile['inputs'][number]>) => checkProfile({
      inputs: expected.inputs.map((input) => input.id === 'input0' ? { ...input, ...changes } : input),
    })
    for (const [field, value] of [['smoothing', 30], ['fallback', 60]] as const) {
      const number = inputs.getByRole('textbox', { name: `IO34 ${field}` })
      await number.fill(String(value))
      await number.press('Tab')
      await expect(inputs.getByRole('button', { name: `Apply IO34 ${field}` })).toBeFocused()
      await page.keyboard.press('Enter')
      await tune({ [field]: value / 100 })
    }
    await inputs.getByRole('checkbox', { name: 'IO34 invert' }).check()
    await tune({ invert: true })
    await chip(34).press('Space')
    await expect(inputs.getByRole('combobox')).toHaveCount(0)

    const runs = await observeRunStarts(page)
    const active = () => page.evaluate(() => (window as unknown as { __reconciliationActiveRuns: number }).__reconciliationActiveRuns)
    const ready = page.getByTestId('controller-saved-programs-pane').getByText('2 of 2 up to date', { exact: true })
    const waitForRun = async (count?: number) => {
      if (count !== undefined) await expect.poll(runs).toBe(count)
      await expect.poll(active).toBe(0)
      await expect(ready).toBeVisible()
    }
    await connectFixture(page)
    await waitForRun(1)
    // The connection persists newly observed hardware facts. Keep the same
    // editing oracle while taking a new durable baseline for those facts.
    const live = await readProfile()
    for (const field of ['inputs', 'globalTransforms', 'patternBindings'] as const) expect(live[field]).toEqual(expected[field])
    expected = live
    const patches: Array<{ accepted: boolean; changed: string[] }> = []
    page.on('response', (response) => {
      const request = response.request()
      if (request.method() !== 'PATCH' || new URL(response.url()).pathname !== apiPath) return
      const modified = request.postDataJSON() as Partial<ControllerProfile>
      const changed = ['inputs', 'patternBindings', 'globalTransforms'].filter((field) => Object.hasOwn(modified, field))
      if (changed.length > 0) patches.push({ accepted: response.ok(), changed })
    })

    const slow = { id: 'slow-mo', type: 'slow-mo', enabled: true } as const
    await wrapperRadio(surface, 'Slow-mo', 'IO34').click()
    await expect(wrapperRadio(surface, 'Slow-mo', 'IO34')).toBeChecked()
    await checkProfile({ globalTransforms: [...expected.globalTransforms, { ...slow, inputId: 'input0' }] })
    await waitForRun(2)
    const createBinding = async (index: number, inputId: string) => {
      await addBinding.click()
      await bindings.getByRole('combobox', { name: 'Input for new binding' }).selectOption(inputId)
      await bindings.getByRole('combobox', { name: 'Pattern for new binding' }).selectOption(installed[index].binding!)
      await checkProfile({ patternBindings: [...expected.patternBindings, {
        id: `binding${expected.patternBindings.length}`, inputId, patternId: installed[index].binding!,
        target: { kind: 'call-exported-slider', name: 'sliderSpeed' },
      }] })
    }
    const samplers = async (boundPin: number, slowMoSlider: boolean, wrapperPin = 34) => {
      const [bound, other] = await Promise.all(installed.map(({ id }) => profileTestSource(page, id)))
      const drivenValue = bound.match(/^[ \t]+sliderSpeed\((\w+)\)/m)?.[1]
      expect(drivenValue).toBeDefined()
      expect(bound).toContain(`var raw = analogRead(${boundPin})`)
      expect(bound).toContain(`${drivenValue} = ${drivenValue} + (raw - ${drivenValue})`)
      expect(bound.includes('export function sliderSlowMo')).toBe(slowMoSlider)
      expect(other).toContain(`analogRead(${wrapperPin})`)
      expect(other).not.toContain('export function sliderSlowMo')
    }
    await createBinding(0, 'input0')
    await waitForRun(3)
    await samplers(34, true)
    const unaffected = (await relay(page, 'savedBytes'))[installed[1].id]
    await expect(bindings.getByText('no slow-mo')).toBeVisible()
    await expect(inputs.locator('button[data-input-used]')).toHaveText(['IO33', 'IO34', 'IO35', 'IO36', 'IO39'])
    await expect(chip(34)).toHaveAttribute('data-input-used', 'true')
    await expect(chip(36)).toHaveAttribute('data-input-used', 'false')
    await expect.poll(() => surface.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
    await capture('binding', bindings)

    const field = bindings.getByRole('combobox', { name: 'Binding input', exact: true })
    for (const [inputId, pin, run] of [['input1', 36, 4], ['input0', 34, 5]] as const) {
      const before = patches.length
      await field.selectOption(inputId)
      await checkProfile({ patternBindings: [{ ...expected.patternBindings[0], inputId }] })
      await waitForRun(run)
      expect(patches.slice(before)).toEqual([{ accepted: true, changed: ['patternBindings'] }])
      await expect(bindings.getByText('no slow-mo')).toHaveCount(inputId === 'input0' ? 1 : 0)
      await samplers(pin, inputId === 'input0')
      expect((await relay(page, 'savedBytes'))[installed[1].id]).toBe(unaffected)
    }

    // Free a destination, then change the pin of the referenced input.
    await chip(39).click()
    await inputs.getByRole('button', { name: 'Remove IO39' }).click()
    await checkProfile({ inputs: expected.inputs.filter(({ pin }) => pin !== 39) })
    await waitForRun()
    let previous = await runs()
    await chip(34).click()
    await expect(openedPin).toHaveAccessibleName('IO34 pin')
    await openedPin.selectOption('39')
    await tune({ pin: 39 })
    await waitForRun(previous + 1)
    await samplers(39, true, 39)

    previous = await runs()
    await createBinding(1, 'input0')
    await waitForRun(previous + 1)
    await expect(bindings.getByText('no slow-mo')).toHaveCount(2)
    const before = patches.length
    previous = await runs()
    await inputs.getByRole('button', { name: 'Remove IO39' }).click()
    await checkProfile({
      inputs: expected.inputs.filter(({ id }) => id !== 'input0'),
      globalTransforms: [...profile.globalTransforms, slow],
      patternBindings: [],
    })
    await waitForRun(previous + 1)
    expect(patches.slice(before)).toEqual([{ accepted: true, changed: ['inputs', 'patternBindings', 'globalTransforms'] }])
    await expect(wrapperRadio(surface, 'Slow-mo', 'Slider')).toBeChecked()
    await expect(field).toHaveCount(0)

    previous = await runs()
    await wrapperRadio(surface, 'Brightness', 'IO36').click()
    await expect(wrapperRadio(surface, 'Brightness', 'IO36')).toBeChecked()
    await checkProfile({ globalTransforms: [...expected.globalTransforms, {
      id: 'hardware-brightness', type: 'hardware-brightness', enabled: true,
      inputId: 'input1', mixinId: 'builtin:hardware-brightness', mode: 'multiply-output',
    }] })
    await waitForRun(previous + 1)
    await createBinding(0, 'input1')
    await waitForRun(previous + 2)
    await expect(bindings.getByText('no bright')).toBeVisible()
    const [withoutBrightness, withBrightness] = await Promise.all(installed.map(({ id }) => profileTestSource(page, id)))
    expect(withoutBrightness).toContain('analogRead(36)')
    expect(withoutBrightness).not.toContain('__px_hardwareBrightnessRgb')
    expect(withBrightness).toContain('analogRead(36)')
    expect(withBrightness).toContain('__px_hardwareBrightnessRgb')
    expect(await surface.innerText()).not.toMatch(/Nothing yet|Use for one Pattern/)
    expect(errors).toEqual([])
  })
}

for (const width of [1440, 420]) {
  test(`Wrapper choices keep one owner and one rewrite at ${width}px (#1300)`, async ({ page }) => {
    test.setTimeout(60_000)
    const errors: string[] = []
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', (error) => errors.push(error.message))
    await page.setViewportSize({ width, height: 1000 })
    await seed(page)

    const surface = page.getByTestId('controller-profile-page')
    const section = surface.locator('section').filter({ has: page.getByRole('heading', { name: 'Wrappers', exact: true }) })
    const radio = (row: string, choice: string) => wrapperRadio(section, row, choice)
    const checked = (row: string) => section.getByRole('radiogroup', { name: row, exact: true })
      .getByRole('radio', { checked: true })
    const request = page.context().request
    const endpoint = `/api/controllers/${profile.id}`
    const stored = async () => {
      const response = await request.get('/api/controllers')
      expect(response.ok()).toBe(true)
      const { controllers } = await response.json() as { controllers: ControllerProfile[] }
      return controllers.find(({ id }) => id === profile.id)!
    }
    const capture = async (state: string) => {
      const directory = process.env.PXLBLZ_1300_UI_PROOF_DIR
      if (directory) {
        await section.scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${directory}/1300-${width}-${state}.png`, animations: 'disabled' })
      }
    }
    await expect(section.getByRole('radiogroup')).toHaveCount(4)
    for (const row of ['Slow-mo', 'Dreamy', 'Brightness', 'Power limit']) {
      await expect(checked(row)).toHaveAccessibleName('Off')
    }
    await expect(radio('Slow-mo', 'Slider')).toBeVisible()
    await expect(radio('Dreamy', 'Slider')).toBeVisible()
    await expect(radio('Brightness', 'Slider')).toHaveCount(0)
    await capture('new')

    const add = surface.getByRole('button', { name: 'Add input', exact: true })
    await radio('Brightness', 'Off').focus()
    await page.keyboard.press('Tab')
    const addCue = section.getByRole('button', { name: 'Add an input', exact: true })
    await expect(addCue).toBeFocused()
    await page.keyboard.press('Space')
    await expect(add).toBeFocused()
    expect((await stored()).inputs).toEqual([])
    await surface.getByRole('group', { name: 'Pin for the new input' }).getByRole('button', { name: 'IO33', exact: true }).click()
    await expect.poll(async () => (await stored()).inputs.map(({ pin }) => pin)).toEqual([33])

    const dial = (id: string, pin: number) => ({ id, pin, signal: 'analog' as const, smoothing: 0.2, fallback: 0, invert: false })
    const inputs = [dial('back', 36), dial('front', 34)]
    const before = [
      ...profile.globalTransforms,
      { id: 'tempo', type: 'slow-mo', enabled: true, inputId: 'front' },
      { id: 'trail', type: 'dreamy', enabled: true },
    ] satisfies ControllerProfile['globalTransforms']
    expect((await request.patch(endpoint, { data: { inputs, globalTransforms: before } })).ok()).toBe(true)
    await page.reload()

    // Brightness is absent in the legacy record, but choosing a pin creates it.
    await expect(checked('Brightness')).toHaveAccessibleName('Off')
    await radio('Brightness', 'IO36').click()
    await expect(radio('Brightness', 'IO36')).toBeChecked()
    const brightness = {
      id: 'hardware-brightness', type: 'hardware-brightness', enabled: true,
      inputId: 'back', mixinId: 'builtin:hardware-brightness', mode: 'multiply-output',
    } as const
    await expect.poll(async () => (await stored()).globalTransforms).toEqual([...before, brightness])
    await page.reload()
    const runs = await observeRunStarts(page)
    const activeRuns = () => page.evaluate(() => (
      window as unknown as { __reconciliationActiveRuns: number }
    ).__reconciliationActiveRuns)
    await connectFixture(page)
    const pane = page.getByTestId('controller-saved-programs-pane')
    const ready = pane.getByText('2 of 2 up to date', { exact: true })
    await expect.poll(runs).toBeGreaterThan(0)
    await expect.poll(activeRuns).toBe(0)
    await expect(ready).toBeVisible()
    await expect(checked('Slow-mo')).toHaveAccessibleName('IO34')
    await expect(checked('Dreamy')).toHaveAccessibleName('Slider')
    await expect(checked('Brightness')).toHaveAccessibleName('IO36')
    const slowLabel = (await section.getByText('Slow-mo', { exact: true }).boundingBox())!
    const slowOff = (await radio('Slow-mo', 'Off').boundingBox())!
    if (width === 420) {
      expect(Math.abs(slowLabel.x - slowOff.x)).toBeLessThanOrEqual(1)
      expect(slowOff.y).toBeGreaterThanOrEqual(slowLabel.y + slowLabel.height)
    } else {
      expect(slowOff.x).toBeGreaterThan(slowLabel.x)
    }
    for (const option of ['IO34', 'IO36']) {
      const lefts = await Promise.all(['Slow-mo', 'Dreamy', 'Brightness'].map(async (row) =>
        (await radio(row, option).boundingBox())!.x))
      expect(Math.max(...lefts) - Math.min(...lefts)).toBeLessThanOrEqual(1)
    }
    await capture('two-inputs')

    const initialRuns = await runs()
    const wrapperPatches: Array<{ accepted: boolean; transforms: ControllerProfile['globalTransforms'] }> = []
    page.on('response', (response) => {
      if (response.request().method() !== 'PATCH' || !new URL(response.url()).pathname.endsWith(endpoint)) return
      const { globalTransforms } = response.request().postDataJSON() as Partial<ControllerProfile>
      if (globalTransforms) wrapperPatches.push({ accepted: response.ok(), transforms: globalTransforms })
    })
    await relay(page, 'holdSaves')
    try {
      await radio('Dreamy', 'Slider').press('ArrowRight')
      await expect(radio('Dreamy', 'IO34')).toBeFocused()
      await expect(checked('Dreamy')).toHaveAccessibleName('IO34')
      await expect(checked('Slow-mo')).toHaveAccessibleName('Slider')
      const takeover = [
        ...profile.globalTransforms,
        { id: 'tempo', type: 'slow-mo', enabled: true },
        { id: 'trail', type: 'dreamy', enabled: true, inputId: 'front' },
        brightness,
      ]
      await expect.poll(async () => (await stored()).globalTransforms).toEqual(takeover)
      await expect.poll(() => relay(page, 'waitingSaveIds')).toHaveLength(1)
      await radio('Dreamy', 'IO34').click()
      expect(wrapperPatches).toEqual([{ accepted: true, transforms: takeover }])
      expect(await runs()).toBe(initialRuns + 1)
      await capture('takeover-keyboard')
    } finally {
      await relay(page, 'releaseSaves')
    }
    await expect.poll(activeRuns).toBe(0)
    await expect(ready).toBeVisible()
    expect(await runs()).toBe(initialRuns + 1)
    for (const id of [first, second]) {
      const source = await profileTestSource(page, id)
      expect(source).toContain('export function sliderSlowMo')
      expect(source).toContain('analogRead(34)')
      expect(source).not.toContain('export function sliderDreamy')
    }

    await radio('Dreamy', 'Off').check()
    await expect.poll(runs).toBe(initialRuns + 2)
    await expect.poll(activeRuns).toBe(0)
    await expect(ready).toBeVisible()
    for (const id of [first, second]) {
      const source = await profileTestSource(page, id)
      expect(source).not.toContain('analogRead(34)')
      expect(source).not.toContain('export function sliderDreamy')
    }
    await radio('Dreamy', 'Slider').check()
    await expect.poll(runs).toBe(initialRuns + 3)
    await expect.poll(activeRuns).toBe(0)
    await expect(ready).toBeVisible()
    for (const id of [first, second]) {
      const source = await profileTestSource(page, id)
      expect(source).toContain('export function sliderDreamy')
      expect(source).not.toContain('analogRead(34)')
    }

    if (width === 420) {
      for (const pin of [33, 35, 39]) {
        await add.click()
        await surface.getByRole('group', { name: 'Pin for the new input' }).getByRole('button', { name: `IO${pin}`, exact: true }).click()
        await expect(radio('Slow-mo', `IO${pin}`)).toBeVisible()
      }
      await expect(add).toHaveCount(0)
      await expect.poll(() => page.evaluate(() =>
        document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
      await expect.poll(() => surface.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
      await expect.poll(() => section.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
      await capture('five-inputs')
    }
    await expect(surface.getByRole('button', { name: /Bind input|Unbind|for a Wrapper|skipped for/i })).toHaveCount(0)
    expect(errors).toEqual([])
  })
}

for (const width of [1440, 641]) {
  test(`Profile Wrapper controls reconcile through the rendered page at ${width}px (#1277b)`, async ({ page }) => {
    const desktop = width === 1440
    const errors: string[] = []
    if (desktop) {
      page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
      page.on('pageerror', (error) => errors.push(error.message))
    }
    const [fit, memory] = [
      { ...managed[0], source: `export function sliderWash(v) {}\n${managed[0].source}` },
      { ...managed[1], source: 'var heavy = array(10200)\nexport function render(i) { rgb(0, 0, heavy[0]) }' },
    ]
    const secondSkip = { ...memory, id: 'pxbManagedMemory2', binding: 'rewrite-memory-second', name: 'Another memory Pattern' }
    const unaffected = { ...fit, id: 'pxbManagedNamesak', binding: 'rewrite-namesake', name: memory.name }
    const show = { ...fit, id: 'pxbManagedShow123', binding: 'show:fixture-1277b', name: 'Fixture Show' }
    const fixturePrograms = [fit, memory, unaffected, ...programs.slice(2), show]
    if (desktop) fixturePrograms.push(secondSkip)
    const seedProfile: ControllerProfile = {
      ...profile,
      lastKnownPixelCount: 64,
      inputs: [{ id: 'knob', pin: 36, signal: 'analog', smoothing: 0.2, fallback: 0.5, invert: false }],
      globalTransforms: [...profile.globalTransforms, {
        id: 'hardware-brightness', type: 'hardware-brightness', mixinId: 'builtin:hardware-brightness',
        mode: 'multiply-output', enabled: false, inputId: '',
      }],
      patternBindings: [{ id: 'wash', inputId: 'knob', patternId: fit.binding!, target: { kind: 'call-exported-slider', name: 'sliderWash' } }],
    }
    await page.setViewportSize({ width, height: 1000 })
    await seed(page, seedProfile, fixturePrograms)
    const runStarts = await observeRunStarts(page)
    await connectFixture(page)

    const profilePage = page.getByTestId('controller-profile-page')
    const pane = page.getByTestId('controller-saved-programs-pane')
    const wrappers = profilePage.locator('section').filter({ has: page.getByRole('heading', { name: 'Wrappers', exact: true }) })
    const pick = (name: string, choice: string) => wrapperRadio(wrappers, name, choice)
    const note = pane.getByText(/^Shows keep their own timing:/)
    const upToDate = pane.getByText(desktop ? '4 of 4 up to date' : '3 of 3 up to date', { exact: true })
    const row = (id: string) => pane.locator(`#${savedRowDomId(id)}`)
    const tag = (id: string, label: string) => row(id).getByText(label, { exact: true })
    const appliedPill = (label: string) => pane.getByRole('region', { name: /^Patterns \(/ })
      .getByRole('list', { name: 'Applied Wrappers' }).getByText(label, { exact: true })
    const skippedTag = (id: string) => row(id).locator('[data-skipped-wrapper="slow-mo"]')
    const proofDir = process.env.PXLBLZ_1277B_UI_PROOF_DIR
    const capture = async (state: string, captureWidth = width) => {
      if (proofDir) await page.screenshot({ path: `${proofDir}/1277b-${captureWidth}-${state}.png` })
    }
    await expect(upToDate).toBeVisible()
    await expect.poll(runStarts).toBe(1)
    for (const name of ['Slow-mo', 'Dreamy', 'Brightness', 'Power limit']) {
      await expect(pick(name, 'Off')).toBeChecked()
    }
    await expect(note).toHaveCount(0)
    await expect(pick('Brightness', 'Off')).toBeChecked()
    await capture('rest')
    const baseline = await relay(page, 'savedBytes')

    await relay(page, 'holdSaves')
    await pick('Slow-mo', 'Slider').check()
    await expect(note).toHaveText('Shows keep their own timing: no Slow-mo.')
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([fit.id])
    await expect(pane.getByText(/Updating \d+ of [34]/)).toBeVisible()
    expect(await relay(page, 'savedBytes')).toEqual(baseline)
    await expect(appliedPill('slow-mo')).toHaveCount(0)
    await capture('updating')
    await pick('Dreamy', 'Slider').check()
    await expect(note).toHaveText('Shows keep their own timing: no Slow-mo or Dreamy.')
    await expect(pane.getByText(/Updating .* · restarted/)).toBeVisible()
    expect(await relay(page, 'waitingSaveIds')).toEqual([fit.id])
    if (desktop) await capture('folded')
    await relay(page, 'acknowledgeSave')
    await expect.poll(async () => (await relay(page, 'waitingSaveIds')).length).toBe(1)
    await relay(page, 'releaseSaves')
    await expect(upToDate).toBeVisible()
    expect(await runStarts()).toBe(2)
    for (const id of [fit.id, unaffected.id]) {
      const source = await profileTestSource(page, id)
      expect(source).toContain('export function sliderSlowMo')
      expect(source).toContain('export function sliderDreamy')
      await expect(tag(id, 'slow-mo')).toHaveCount(0)
      await expect(tag(id, 'dreamy')).toHaveCount(0)
    }
    await expect(appliedPill('slow-mo')).toBeVisible()
    await expect(appliedPill('dreamy')).toBeVisible()
    const memoryIds = desktop ? [memory.id, secondSkip.id] : [memory.id]
    for (const id of memoryIds) {
      expect((await relay(page, 'savedBytes'))[id]).toBe(baseline[id])
      await expect(skippedTag(id)).toBeVisible()
    }
    await expect(row(show.id).locator('[data-skipped-wrapper]')).toHaveCount(0)
    await expect(tag(show.id, 'slow-mo')).toHaveCount(0)
    await expect(tag(show.id, 'dreamy')).toHaveCount(0)
    expect((await relay(page, 'savedBytes'))[programs[3].id]).toBe(baseline[programs[3].id])

    await relay(page, 'holdSaves')
    await pick('Dreamy', 'Off').check()
    await expect(note).toHaveText('Shows keep their own timing: no Slow-mo.')
    await expect(appliedPill('dreamy').locator('..')).toHaveText('dreamy, being removed')
    await relay(page, 'releaseSaves')
    await expect(appliedPill('dreamy')).toHaveCount(0)
    await expect(wrappers.getByRole('button', { name: /skipped for Slow-mo/ })).toHaveCount(0)
    const firstSkipped = skippedTag(desktop ? secondSkip.id : memory.id)
    const skippedBinding = desktop ? secondSkip.binding : memory.binding
    const tooltip = firstSkipped.getByRole('tooltip', { includeHidden: true })
    const receipt = await page.context().request.get('/api/controller-metadata/controller-push-records')
    expect(receipt.ok()).toBe(true)
    const { value } = await receipt.json() as { value: ControllerPushRecords }
    const reason = formatWrapperSkipReason(value[ip][skippedBinding!].wrapperOutcome!.skipped['slow-mo']!)
    await expect(firstSkipped).toHaveAccessibleDescription(reason)
    await expect(tooltip).toBeHidden()
    await firstSkipped.hover()
    await expect(tooltip).toHaveText(reason)
    const paneBounds = (await pane.boundingBox())!
    const tipBounds = (await tooltip.boundingBox())!
    expect(tipBounds.x).toBeGreaterThanOrEqual(paneBounds.x)
    expect(tipBounds.x + tipBounds.width).toBeLessThanOrEqual(paneBounds.x + paneBounds.width)
    await capture('skip-hover')
    await page.mouse.move(0, 0)
    await firstSkipped.focus()
    await expect(firstSkipped).toBeFocused()
    await expect(tooltip).toBeVisible()
    await capture('skip-focus')
    if (!desktop && proofDir) {
      // The desktop flow has two memory skips. Keep the single-skip proof at both widths.
      await page.setViewportSize({ width: 1440, height: 1000 })
      await firstSkipped.blur()
      await firstSkipped.hover()
      await expect(tooltip).toHaveText(reason)
      await capture('single-skip-hover', 1440)
      await page.mouse.move(0, 0)
      await firstSkipped.focus()
      await expect(firstSkipped).toBeFocused()
      await expect(tooltip).toHaveText(reason)
      await capture('single-skip-focus', 1440)
      await page.setViewportSize({ width, height: 1000 })
    }
    await firstSkipped.focus()
    await expect(firstSkipped).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(tooltip).toBeHidden()
    await expect(firstSkipped).toBeFocused()

    if (desktop) {
      await profilePage.getByRole('button', { name: 'IO36', exact: true }).focus()
      const visited: string[] = []
      for (let index = 0; index < 45 && !visited.includes('saved'); index += 1) {
        const section = await page.evaluate(() => {
          const active = document.activeElement
          if (active?.closest('[data-testid="controller-saved-programs-pane"] tbody tr')) return 'saved'
          const heading = active?.closest('section')?.querySelector('h2')
          return heading && ['Inputs', 'Wrappers', 'Pattern bindings'].includes(heading.textContent ?? '') ? heading.textContent : ''
        })
        if (section && visited.at(-1) !== section) visited.push(section)
        await page.keyboard.press('Tab')
      }
      expect(visited).toEqual(['Inputs', 'Wrappers', 'Pattern bindings', 'saved'])
    }
    for (const surface of [profilePage, pane]) {
      await expect.poll(() => surface.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0)
    }
    await expect(row(fit.id).getByRole('cell').nth(2).locator('[aria-label]')).toBeVisible()
    await row(fit.id).getByRole('button', { name: 'Run Aurora on the Controller' }).click({ trial: true })
    await row(fit.id).getByRole('button', { name: 'Delete Aurora from the Controller' }).click({ trial: true })

    await pick('Slow-mo', 'Off').check()
    await expect(note).toHaveCount(0)
    await expect(upToDate).toBeVisible()
    await expect(appliedPill('slow-mo')).toHaveCount(0)

    const unboundSource = await profileTestSource(page, fit.id)
    await expect(pick('Brightness', 'Off')).toBeChecked()
    await pick('Brightness', 'IO36').check()
    await expect(pick('Brightness', 'IO36')).toBeChecked()
    await expect(appliedPill('bright')).toBeVisible()
    expect(await profileTestSource(page, unaffected.id)).toContain('__px_hardwareBrightnessRgb')
    expect(await profileTestSource(page, fit.id)).toBe(unboundSource)
    await expect(tag(fit.id, 'IO36 → sliderWash')).toBeVisible()
    await wrappers.scrollIntoViewIfNeeded()
    await capture('brightness')
    await pick('Brightness', 'Off').check()
    await expect(pick('Brightness', 'Off')).toBeChecked()
    await expect(upToDate).toBeVisible()
    await expect(appliedPill('bright')).toHaveCount(0)
    expect(await profileTestSource(page, unaffected.id)).not.toContain('__px_hardwareBrightnessRgb')
    expect(await profileTestSource(page, fit.id)).toBe(unboundSource)
    await capture('unbound')

    await relay(page, 'disconnect')
    await expect(pane.getByText(/Nothing to show while offline/)).toBeVisible()
    const beforeOffline = await relay(page, 'savedBytes')
    await pick('Dreamy', 'Slider').check()
    await expect(pane.getByText(new RegExp(`waiting for ${profile.name}`))).toBeVisible()
    expect(await relay(page, 'savedBytes')).toEqual(beforeOffline)
    expect(await relay(page, 'waitingSaveIds')).toEqual([])
    await relay(page, 'reconnect')
    await expect(note).toHaveText('Shows keep their own timing: no Dreamy.')
    await expect(appliedPill('dreamy')).toBeVisible()
    await expect(upToDate).toBeVisible()
    expect(await profileTestSource(page, fit.id)).toContain('export function sliderDreamy')
    await pick('Dreamy', 'Off').check()
    await expect(note).toHaveCount(0)
    await expect(appliedPill('dreamy')).toHaveCount(0)
    await pick('Power limit', 'On').check()
    await expect(wrappers.getByRole('slider', { name: 'Power cap duty percent' })).toBeVisible()
    await expect(wrappers.getByText('25% fixed cap')).toBeVisible()
    await expect(appliedPill('power')).toBeVisible()
    await expect(upToDate).toBeVisible()
    await capture('power')

    await page.reload()
    await expect(pick('Brightness', 'Off')).toBeChecked()
    const stored = await page.context().request.get('/api/controllers')
    expect(stored.ok()).toBe(true)
    const { controllers } = await stored.json() as { controllers: ControllerProfile[] }
    const durable = controllers.find(({ id }) => id === profile.id)!
    expect(durable.patternBindings).toEqual(seedProfile.patternBindings)
    expect(durable.globalTransforms.find(({ type }) => type === 'hardware-brightness'))
      .toMatchObject({ enabled: false, inputId: '' })
    const patternResponse = await page.context().request.get('/api/patterns')
    expect(patternResponse.ok()).toBe(true)
    const { patterns } = await patternResponse.json() as { patterns: Array<{ id: string; src: string }> }
    expect(patterns.find(({ id }) => id === fit.binding)?.src).toBe(fit.source)
    expect(errors).toEqual([])
  })
}

test('Wrapper profile reconciliation writes only effective changes at the Controller transport (#1279)', async ({ page }) => {
  const [fit, refused] = [
    { ...managed[0], source: 'export function sliderWash(v) {}\nexport function render(i) { rgb(0.9, i/pixelCount, 0.2) }' },
    { ...managed[1], source: 'var large = array(10200)\nexport function render(i) { rgb(0, 0, large[0]) }' },
  ]
  const fixturePrograms = [fit, refused, ...programs.slice(2)]
  await seed(page, { ...profile, lastKnownPixelCount: 1133 }, fixturePrograms, 1133)
  const runStarts = await observeRunStarts(page)
  await page.getByRole('button', { name: 'Connect a Controller', exact: true }).click()
  await page.getByRole('textbox', { name: 'Controller IP address' }).fill(ip)
  await page.getByTestId('controller-go').click()
  const controller = page.getByTestId('controller-pill')
  await expect(controller).toHaveAttribute('data-phase', 'live')
  await expect.poll(runStarts).toBe(1)

  const setWrappers = (slowMo: boolean, dreamy: boolean) => page.evaluate(async ({ profileId, slowMo, dreamy }) => {
    const path = new URL('/PXLBLZ-IDE/src/store/controllerProfileStore.ts', location.origin).href
    const { useControllerProfileStore } = await import(/* @vite-ignore */ path) as typeof import('../src/store/controllerProfileStore')
    const state = useControllerProfileStore.getState()
    await state.setWrapperEnabled(profileId, 'slow-mo', slowMo)
    await state.setWrapperEnabled(profileId, 'dreamy', dreamy)
  }, { profileId: profile.id, slowMo, dreamy })
  const reconcile = () => page.evaluate(async (profileId) => {
    const path = new URL('/PXLBLZ-IDE/src/store/controllerStore.ts', location.origin).href
    const { useControllerStore } = await import(/* @vite-ignore */ path) as typeof import('../src/store/controllerStore')
    await useControllerStore.getState().reconcileControllerProfile(profileId)
  }, profile.id)
  const writes = () => page.evaluate(() => {
    const { __fakeControllerWrites: writes } = window as unknown as {
      __fakeControllerWrites: Array<{ savedProgramId?: string; setControls?: Record<string, number> }>
    }
    return {
      ids: writes.flatMap((write) => write.savedProgramId ? [write.savedProgramId] : []),
      values: writes.flatMap((write) => write.setControls ? [write.setControls] : []),
    }
  })
  const readSources = () => page.evaluate(async (ids) => {
    const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
    const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
    const provider = getControllerProvider()
    return Promise.all(ids.map(async (id) => (await provider.readSavedProgram(id))?.sourceCode))
  }, programIds)
  const records = async () => {
    const response = await page.context().request.get('/api/controller-metadata/controller-push-records')
    expect(response.ok()).toBe(true)
    return (await response.json() as { value: ControllerPushRecords }).value[ip]
  }
  const baseline = await readSources()
  await setWrappers(true, true)
  await reconcile()
  await expect(page.getByText(/^Shows keep their own timing:/)).toHaveCount(0)
  const [wrapped, ...unwrapped] = await readSources()
  expect(wrapped).toContain('export function sliderSlowMo')
  expect(wrapped).toContain('export function sliderDreamy')
  expect(unwrapped).toEqual(baseline.slice(1))
  expect(await writes()).toEqual({ ids: [first], values: [] })
  expect((await records())[refused.binding!].wrapperOutcome).toMatchObject({
    applied: [],
    skipped: { 'slow-mo': { reason: 'array-budget' }, dreamy: { reason: 'array-budget' } },
  })
  await reconcile()
  expect((await writes()).ids).toEqual([first])
  const setValues = () => page.evaluate(async ({ fit, parking }) => {
    const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
    const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
    const provider = getControllerProvider()
    await provider.setActiveProgram(fit, { save: false })
    await provider.setControls({ sliderSlowMo: 0.3, sliderWash: 0.7 }, true)
    await provider.setActiveProgram(parking, { save: false })
    await provider.getConfig()
  }, { fit: first, parking: programs[3].id })
  await setValues()
  await reconcile()
  expect(await writes()).toEqual({ ids: [first], values: [{ sliderSlowMo: 0.3, sliderWash: 0.7 }] })

  // The target has room for both at 1133, and for Slow-mo alone at 1134.
  for (const [count, expectedIds, wrapper] of [
    [1134, [first, first], 'slow-mo'],
    [1703, [first, first, first], null],
  ] as const) {
    if (count === 1703) {
      await setWrappers(true, false)
      await reconcile()
      expect((await writes()).ids).toEqual([first, first])
    }
    await page.evaluate(async (pixelCount) => {
      const path = new URL('/PXLBLZ-IDE/src/store/controllerPanelStore.ts', location.origin).href
      const { useControllerPanelStore } = await import(/* @vite-ignore */ path) as typeof import('../src/store/controllerPanelStore')
      await useControllerPanelStore.getState().setPixelCount(pixelCount)
    }, count)
    await expect.poll(async () => (await writes()).ids).toEqual(expectedIds)
    await reconcile()
    expect((await records())[fit.binding!].wrapperOutcome?.applied).toEqual(wrapper ? [wrapper] : [])
  }
  expect(await readSources()).toEqual(baseline)
  await setWrappers(false, false)
  await reconcile()
  expect((await writes()).ids).toEqual([first, first, first])
  expect(await readSources()).toEqual(baseline)

  await setWrappers(true, false)
  // Let the managed Pattern wrap again to exercise export isolation while the
  // destination Controller has an enabled Wrapper.
  await page.evaluate(async () => {
    const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
    const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
    await getControllerProvider().setPixelCount(1133, true)
  })
  await reconcile()
  expect((await readSources())[0]).toContain('export function sliderSlowMo')
  const controls = await page.evaluate(async ({ fit, parking }) => {
    const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
    const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
    const provider = getControllerProvider()
    await provider.setActiveProgram(parking, { save: false })
    await provider.setActiveProgram(fit, { save: false })
    const config = await provider.getConfig()
    return { id: config.activeProgramId, values: config.activeControls }
  }, { fit: first, parking: programs[3].id })
  expect(controls).toEqual({ id: first, values: { sliderSlowMo: 0.3, sliderWash: 0.7 } })
  expect((await writes()).values).toEqual([{ sliderSlowMo: 0.3, sliderWash: 0.7 }])

  await page.goto(`studio/patterns/${fit.binding}`)
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Pattern actions' }).click()
  await page.getByRole('menuitem', { name: 'Download .epe' }).click()
  const exported = parseEpe(await readFile((await (await downloaded).path())!, 'utf8'))
  expect(stripPxlblzBanner(exported.src)).toBe(fit.source)
})

for (const width of [1440, 641]) {
  test(`Wrapper input binding reconciles saved Patterns at ${width}px (#1278 F1)`, async ({ page }) => {
    // Six real transport reconnects and a fresh profile load share this flow.
    test.setTimeout(60_000)
    const source = 'export function sliderWash(v) {}\nexport function render(i) { rgb(i/pixelCount, 0.3, 0.1) }'
    const fit = { ...managed[0], source }
    const optOut = { ...managed[1], source }
    const independent = { id: 'pxbDifferentInput', name: 'Ripple', binding: 'rewrite-ripple', source }
    const clash = { ...independent, id: 'pxbNameCollision1', name: 'Name collision', binding: 'rewrite-clash',
      source: `export function sliderSlowMo(v) {}\n${source}` }
    const memory = { ...independent, id: 'pxbMemoryRefusal1', name: 'Memory skip', binding: 'rewrite-memory',
      source: 'var heavy = array(10200)\nexport function render(i) { rgb(0, 0, heavy[0]) }' }
    const show = { ...independent, id: 'pxbPortableShow01', name: 'Fixture Show', binding: 'show:fixture-1278' }
    const foreign = programs[3]
    const fixturePrograms = [fit, optOut, independent, clash, memory, show, foreign]
    const input = { id: 'tempo', pin: 33, signal: 'analog' as const, smoothing: 0.2, fallback: 0, invert: false }
    const seedProfile: ControllerProfile = {
      ...profile,
      lastKnownPixelCount: 64,
      inputs: [input, { ...input, id: 'wash', pin: 36 }],
      globalTransforms: [...profile.globalTransforms, { id: 'slow-mo', type: 'slow-mo', enabled: true }],
      patternBindings: [
        { id: 'opt-out', patternId: optOut.binding!, inputId: input.id, target: { kind: 'call-exported-slider', name: 'sliderWash' } },
        { id: 'independent', patternId: independent.binding, inputId: 'wash', target: { kind: 'call-exported-slider', name: 'sliderWash' } },
      ],
    }
    await page.setViewportSize({ width, height: 1000 })
    await seed(page, seedProfile, fixturePrograms)
    const request = page.context().request
    const showFixture = createShowWithOutputContract(show.binding.slice(5), show.name,
      createPortableShowOutputContract({ referenceMapId: 'plane', referencePixelCount: 64 }))
    await seedShowV2(page, showFixture, show.name)

    const runStarts = await observeRunStarts(page)
    const activeRuns = () => page.evaluate(() => (
      window as unknown as { __reconciliationActiveRuns: number }
    ).__reconciliationActiveRuns)
    const pane = page.getByTestId('controller-saved-programs-pane')
    const pill = page.getByTestId('controller-pill')
    const done = pane.getByText('6 of 6 up to date', { exact: true })
    const waitForRun = async (previous: number) => {
      await expect.poll(runStarts).toBe(previous + 1)
      await expect.poll(activeRuns).toBe(0)
      await expect(done).toBeVisible()
    }
    const saves = () => page.evaluate(() => (
      window as unknown as { __fakeControllerWrites: Array<{ savedProgramId?: string }> }
    ).__fakeControllerWrites.flatMap(({ savedProgramId }) => savedProgramId ? [savedProgramId] : []))
    // Activation sends an empty volatile setControls to clear its temporary
    // Control map. Count all value writes and any request to persist Controls.
    const valueWrites = async () => (await relay(page, 'controlWrites'))
      .filter(({ values, save }) => save || Object.keys(values).length > 0)
    const readPrograms = () => page.evaluate(async (ids) => {
      const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
      const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
      return Promise.all(ids.map((id) => getControllerProvider().readSavedProgram(id)))
    }, fixturePrograms.map(({ id }) => id))
    const storedProfile = async (id = seedProfile.id) => {
      const response = await request.get('/api/controllers')
      expect(response.ok()).toBe(true)
      const { controllers } = await response.json() as { controllers: ControllerProfile[] }
      const stored = controllers.find((item) => item.id === id)
      if (!stored) throw new Error(`Profile ${id} is missing after write`)
      return stored
    }
    const reconnectWithoutSave = async () => {
      const writeLog = await saves()
      const started = await runStarts()
      await relay(page, 'disconnect')
      await expect(pill).not.toHaveAttribute('data-phase', 'live')
      await relay(page, 'reconnect')
      await expect(pill).toHaveAttribute('data-phase', 'live')
      await waitForRun(started)
      expect(await saves()).toEqual(writeLog)
    }
    const capture = async (state: string) => {
      const proofDir = process.env.PXLBLZ_1278B_UI_PROOF_DIR
      if (proofDir) await page.screenshot({ path: `${proofDir}/1278b-${width}-${state}.png` })
    }
    const wrappers = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Wrappers', exact: true }) })
    const slow = (choice: string) => wrapperRadio(wrappers, 'Slow-mo', choice)

    await connectFixture(page)
    await waitForRun(0)
    const baselineBytes = await relay(page, 'savedBytes')
    const baselinePrograms = await readPrograms()
    expect(baselinePrograms.map((program) => program?.programId)).toEqual(fixturePrograms.map(({ id }) => id))
    expect(baselinePrograms[0]?.sourceCode).toContain('export function sliderSlowMo')
    expect(baselinePrograms[5]?.stamp).toMatchObject({ kind: 'show', id: showFixture.id })
    expect(baselinePrograms[5]?.sourceCode).not.toContain('export function sliderSlowMo')
    expect(await saves()).toContain(show.id)
    await reconnectWithoutSave()

    await page.evaluate(async (id) => {
      const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
      const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
      const provider = getControllerProvider()
      await provider.setActiveProgram(id, { save: false })
      await provider.setControls({ sliderSlowMo: 0.3 }, true)
      await provider.getConfig()
    }, fit.id)
    const valueWrite = { programId: fit.id, values: { sliderSlowMo: 0.3 }, save: true }
    expect(await valueWrites()).toEqual([valueWrite])

    const baselineSaves = await saves()
    const beforeBind = await runStarts()
    await expect(slow('Slider')).toBeChecked()
    await slow('Slider').press('ArrowRight')
    await expect(slow('IO33')).toBeChecked()
    await expect(slow('IO33')).toBeFocused()
    await waitForRun(beforeBind)
    await wrappers.scrollIntoViewIfNeeded()
    await capture('bound-wrapper')
    const rowBinding = await storedProfile()
    expect(rowBinding.patternBindings).toEqual(seedProfile.patternBindings)
    expect(rowBinding.globalTransforms).toContainEqual({ id: 'slow-mo', type: 'slow-mo', enabled: true, inputId: input.id })

    const appliedIds = [fit.id, independent.id]
    expect((await saves()).slice(baselineSaves.length).sort()).toEqual([...appliedIds].sort())
    const boundPrograms = await readPrograms()
    const boundBytes = await relay(page, 'savedBytes')
    const exportNames = (source: string | null | undefined) =>
      Array.from((source ?? '').matchAll(/^export function (\w+)/gm), ([, name]) => name)
    for (const index of [0, 2]) {
      expect(boundPrograms[index]?.sourceCode).toContain('analogRead(33)')
      expect(exportNames(boundPrograms[index]?.sourceCode)).toEqual(
        exportNames(baselinePrograms[index]?.sourceCode).filter((name) => name !== 'sliderSlowMo'),
      )
      expect(boundBytes[fixturePrograms[index].id]).not.toBe(baselineBytes[fixturePrograms[index].id])
    }
    expect(boundPrograms[1]?.sourceCode).toContain('export function sliderSlowMo')
    expect(await relay(page, 'savedControls')).toEqual({ [fit.id]: valueWrite.values })
    for (const index of [1, 3, 4, 5, 6]) {
      expect(boundPrograms[index]).toEqual(baselinePrograms[index])
      const { id } = fixturePrograms[index]
      expect(boundBytes[id]).toBe(baselineBytes[id])
    }
    await reconnectWithoutSave()

    const togglePanel = page.getByRole('button', { name: `Toggle ${profile.name} panel`, exact: true })
    await togglePanel.click()
    const panel = page.getByTestId('controller-panel-popover')
    const panelInput = (name: string) => panel.locator('[data-deck="cell"]').getByText(name, { exact: true })
    await expect(panelInput('IO33')).toBeVisible()
    await expect(panel.getByRole('slider', { name: 'Slow-mo', exact: true })).toHaveCount(0)
    await capture('panel-input')
    await togglePanel.click()

    const afterBindSaves = await saves()
    const beforeSample = await runStarts()
    await page.getByTestId('controller-profile-page').getByRole('button', { name: 'IO33', exact: true }).click()
    await page.getByRole('checkbox', { name: 'IO33 invert' }).check()
    await waitForRun(beforeSample)
    // Embers opts out of the Wrapper input but its own Control still samples it.
    const samplingIds = [...appliedIds, optOut.id]
    expect((await saves()).slice(afterBindSaves.length).sort()).toEqual(samplingIds.sort())
    const sampledBytes = await relay(page, 'savedBytes')
    for (const id of samplingIds) expect(sampledBytes[id]).not.toBe(boundBytes[id])
    const sampledPrograms = await readPrograms()
    expect(sampledPrograms[1]?.sourceCode).toContain('export function sliderSlowMo')
    await reconnectWithoutSave()

    const afterSampleSaves = await saves()
    const beforeUnbind = await runStarts()
    await slow('Slider').check()
    await waitForRun(beforeUnbind)
    expect((await saves()).slice(afterSampleSaves.length).sort()).toEqual([...appliedIds].sort())
    const restoredPrograms = await readPrograms()
    expect(restoredPrograms.map((program) => program?.sourceCode)).toEqual(
      baselinePrograms.map((program, index) => index === 1 ? sampledPrograms[index]?.sourceCode : program?.sourceCode),
    )
    expect(await relay(page, 'savedControls')).toEqual({ [fit.id]: valueWrite.values })
    expect(await valueWrites()).toEqual([valueWrite])
    await reconnectWithoutSave()
    await togglePanel.click()
    await expect(panel.getByRole('slider', { name: 'Slow-mo', exact: true })).toHaveValue('0.3')
    await togglePanel.click()

    const beforeOverlap = await runStarts()
    await relay(page, 'holdSaves')
    await wrapperRadio(wrappers, 'Dreamy', 'Slider').check()
    await expect.poll(() => relay(page, 'waitingSaveIds')).toHaveLength(1)
    const held = await relay(page, 'waitingSaveIds')
    await slow('IO33').check()
    await expect(pane.getByText(/Updating .* · restarted/)).toBeVisible()
    expect(await runStarts()).toBe(beforeOverlap + 1)
    expect(await relay(page, 'waitingSaveIds')).toEqual(held)
    await relay(page, 'releaseSaves')
    await waitForRun(beforeOverlap)
    const finalPrograms = await readPrograms()
    expect(finalPrograms[0]?.sourceCode).toContain('analogRead(33)')
    expect(finalPrograms[0]?.sourceCode).not.toContain('export function sliderSlowMo')
    expect(finalPrograms[5]).toEqual(baselinePrograms[5])
    expect(finalPrograms[6]).toEqual(baselinePrograms[6])
    expect(await valueWrites()).toEqual([valueWrite])
    await reconnectWithoutSave()

    const fresh = { ...seedProfile, id: 'rewrites-1278-fresh', deviceId: 'pixelblaze_pb32_665544332212', lastSeenIp: '192.168.8.225' }
    expect((await request.post('/api/controllers', { data: fresh })).ok()).toBe(true)
    await page.goto(`studio/controllers/${fresh.id}`)
    await slow('IO33').check()
    await expect(slow('IO33')).toBeChecked()
    await expect.poll(async () => {
      const { globalTransforms, patternBindings, inputs } = await storedProfile(fresh.id)
      return { globalTransforms, patternBindings, inputs }
    }).toEqual({ globalTransforms: rowBinding.globalTransforms, patternBindings: rowBinding.patternBindings, inputs: rowBinding.inputs })
  })
}

async function observeRunStarts(page: Page, profileId = profile.id) {
  await page.evaluate(async (profileId) => {
    const path = new URL('/PXLBLZ-IDE/src/store/controllerReconciliationQueue.ts', location.origin).href
    const { ControllerReconciliationQueue } = await import(/* @vite-ignore */ path) as typeof import('../src/store/controllerReconciliationQueue')
    const request = ControllerReconciliationQueue.prototype.request
    let starts = 0
    let active = 0
    ControllerReconciliationQueue.prototype.request = function (id, trigger, run) {
      if (id !== profileId) return request.call(this, id, trigger, run)
      return request.call(this, id, trigger, async (flight) => {
        starts += 1
        active += 1
        try {
          await run(flight)
        } finally {
          active -= 1
        }
      })
    }
    Object.defineProperty(window, '__reconciliationRunStarts', { get: () => starts })
    Object.defineProperty(window, '__reconciliationActiveRuns', { get: () => active })
  }, profileId)
  return () => page.evaluate(() => (window as unknown as { __reconciliationRunStarts: number }).__reconciliationRunStarts)
}

/** Restore the bytes an old writer put in the input JSON column. The current
 * API would strip those keys, so an API-only seed would miss adoption on read. */
async function seedLegacyInputColumn(page: Page, legacy: ReturnType<typeof prePinLabelProfile>) {
  const directory = process.env.PXLBLZ_D1_PERSIST_TO
  if (!directory) throw new Error('The legacy input fixture needs the isolated Playwright D1 database.')
  const me = await page.context().request.get('/api/me')
  expect(me.ok()).toBe(true)
  const { user: { id: userId } } = await me.json() as { user: { id: string } }
  expect(userId).toMatch(/^github:playwright-worker-\d+$/)
  const matching = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sqlite'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      using db = new DatabaseSync(path, { readOnly: true })
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'controller_profiles'").get()) return false
      return Boolean(db.prepare('SELECT 1 FROM controller_profiles WHERE user_id = ? AND id = ?').get(userId, legacy.id))
    })
  expect(matching).toHaveLength(1)
  using db = new DatabaseSync(matching[0])
  db.exec('PRAGMA busy_timeout = 2000')
  expect(db.prepare('UPDATE controller_profiles SET inputs_json = ? WHERE user_id = ? AND id = ?')
    .run(JSON.stringify(legacy.inputs), userId, legacy.id).changes).toBe(1)
}

for (const width of [1440, 420]) {
  const capture = async (page: Page, state: string) => {
    const proof = process.env.PXLBLZ_1299_UI_PROOF_DIR
    if (proof) await page.screenshot({ path: join(proof, `1299-${width}-${state}.png`) })
  }

  test(`#1299 adopts a pre-pin-label program without Save at ${width}px`, async ({ page }) => {
    const legacy = prePinLabelProfile('slow-mo')
    const saved = PRE_PIN_LABEL_DELIVERY['slow-mo']
    const program = { id: 'pxbInputProof001', name: 'Legacy Pattern' }
    const stampedAt = '2026-12-07T22:00:00.000Z'
    const savedSource = stampArtifact(saved.source, {
      kind: 'pattern', id: ADOPTION_PATTERN_ID, name: program.name, transforms: [...saved.transforms], stampedAt,
    })
    const bytes = {
      [program.id]: Buffer.from(encodePbp({ ...program, sourceCode: savedSource, byteCode: new Uint8Array(8) })).toString('base64'),
    }
    await page.setViewportSize({ width, height: 960 })
    await installFakeControllerHelper(page, {
      address: ip, programs: [program], activeProgramId: program.id, deviceName: legacy.name,
      boardType: 'pb32', mac: '11:22:33:44:55:66', pixelCount: ADOPTION_PIXEL_COUNT,
      savedProgramData: bytes, trackSavedPrograms: true,
    })
    const request = page.context().request
    expect((await request.post('/api/controllers', { data: legacy })).ok()).toBe(true)
    await seedLegacyInputColumn(page, legacy)
    expect((await request.post('/api/patterns', {
      data: { id: ADOPTION_PATTERN_ID, name: program.name, src: ADOPTION_SOURCE, controls: {}, updatedAt: 1 },
    })).ok()).toBe(true)
    const metadata = {
      'controller-bindings': { [ADOPTION_PATTERN_ID]: program.id },
      'controller-push-records': {
        [ADOPTION_PATTERN_ID]: {
          name: program.name, transforms: saved.transforms, stampedAt,
          artifactHash: artifactHash(saved.source), sourceHash: artifactHash(ADOPTION_SOURCE),
          profileSignature: saved.artifactSignature, wrapperOutcome: saved.outcome,
          wrapperProgramId: program.id, wrapperPixelCount: ADOPTION_PIXEL_COUNT,
        },
      },
    }
    for (const [key, value] of Object.entries(metadata)) {
      expect((await request.put(`/api/controller-metadata/${key}`, { data: { value: { [ip]: value } } })).ok()).toBe(true)
    }

    await page.goto(`studio/controllers/${legacy.id}`)
    const pane = page.getByTestId('controller-saved-programs-pane')
    // The 420px workspace hides its right pane. The center route and the
    // Controller panel still exercise adoption at that width.
    await expect(page.getByTestId('controller-profile-page')).toBeVisible()
    const runs = await observeRunStarts(page, legacy.id)
    await connectFixture(page)
    await expect.poll(runs).toBeGreaterThan(0)
    await expect.poll(() => page.evaluate(() => (
      window as unknown as { __reconciliationActiveRuns: number }
    ).__reconciliationActiveRuns)).toBe(0)
    await expect(pane.getByText('1 of 1 up to date', { exact: true })).toHaveCount(1)
    expect(await page.evaluate(() => (
      window as unknown as { __fakeControllerWrites: Array<{ savedProgramId?: string }> }
    ).__fakeControllerWrites.filter(({ savedProgramId }) => savedProgramId))).toEqual([])
    expect(await relay(page, 'savedBytes')).toEqual(bytes)

    await page.getByRole('button', { name: `Toggle ${legacy.name} panel`, exact: true }).click()
    const panel = page.getByTestId('controller-panel-popover')
    await expect(panel.locator('[data-deck="cell"]').getByText('IO34', { exact: true })).toBeVisible()
    await expect(panel.getByRole('slider', { name: 'Slow-mo', exact: true })).toHaveCount(0)
    await capture(page, 'panel')
  })

  test(`#1299 edits pin chips and removes the Brightness driver at ${width}px`, async ({ page }) => {
    const legacy = prePinLabelProfile('brightness')
    const request = page.context().request
    expect((await request.post('/api/controllers', { data: legacy })).ok()).toBe(true)
    await page.setViewportSize({ width, height: 960 })
    await page.goto(`studio/controllers/${legacy.id}`)
    const profilePage = page.getByTestId('controller-profile-page')
    const dial = profilePage.locator('section').filter({ has: page.getByRole('heading', { name: 'Inputs', exact: true }) })
    const chip = dial.getByRole('button', { name: 'IO34', exact: true })
    await expect(chip).toBeVisible()
    await expect(dial.getByRole('textbox', { name: /input name/i })).toHaveCount(0)
    await chip.click()
    const pinField = dial.getByRole('combobox', { name: / pin$/ })
    await expect(pinField).toHaveAccessibleName('IO34 pin')
    await expect(pinField.getByRole('option')).toHaveText(['IO33', 'IO34', 'IO35', 'IO39'])
    await expect(pinField).toHaveValue('34')
    await expect(dial.getByRole('combobox', { name: /signal/i })).toHaveCount(0)
    await expect.poll(() => profilePage.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await pinField.focus()
    await dial.scrollIntoViewIfNeeded()
    await capture(page, 'pin-field')

    await dial.getByRole('button', { name: 'Remove IO34' }).click()
    await expect(chip).toHaveCount(0)
    const reloadProfile = async () => {
      const response = await request.get(`/api/controllers/${legacy.id}`)
      expect(response.ok()).toBe(true)
      return (await response.json() as { controller: ControllerProfile }).controller
    }
    const [brightness] = legacy.globalTransforms
    const { name: _oldLabel, ...remaining } = legacy.inputs[1]
    await expect.poll(reloadProfile).toMatchObject({
      inputs: [remaining],
      globalTransforms: [{ ...brightness, enabled: false, inputId: '' }],
    })
    await page.reload()
    await expect(dial.getByRole('button', { name: 'IO36', exact: true })).toBeVisible()
    await expect(wrapperRadio(profilePage, 'Brightness', 'Off')).toBeChecked()
    await expect(page.getByTestId('controller-profile-save-failure')).toHaveCount(0)
    await capture(page, 'brightness-off')
  })

  test(`#1299 offers a pin repair only when it can save at ${width}px`, async ({ page }) => {
    const errors: string[] = []
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', (error) => errors.push(error.message))
    const input = { signal: 'analog' as const, smoothing: 0.2, fallback: 0, invert: false }
    const first = { ...input, id: 'first', pin: 33 }
    const second = { ...input, id: 'second', pin: 34 }
    const fixture = { ...profile, id: 'pin-correction-1299', name: 'Pin correction fixture', inputs: [first, second] }
    const request = page.context().request
    const apiPath = `/api/controllers/${fixture.id}`
    expect((await request.post('/api/controllers', {
      data: { ...fixture, inputs: [first, { ...second, pin: 35 }] },
    })).ok()).toBe(true)
    // The current API cannot create these old records. Replay their input
    // fields on list reads and leave the actual PATCH and readback untouched.
    let legacyInputs: ControllerProfile['inputs'] | undefined = [first, { ...second, pin: 25 }]
    await page.route('**/api/controllers', async (route) => {
      const inputs = legacyInputs
      if (!inputs || route.request().method() !== 'GET') return route.continue()
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      const { controllers } = await response.json() as { controllers: ControllerProfile[] }
      await route.fulfill({
        response,
        json: { controllers: controllers.map((item) => item.id === fixture.id ? { ...item, inputs } : item) },
      })
    })

    const patches: string[] = []
    const duplicateKeyWarnings: string[] = []
    page.on('request', (sent) => {
      const path = new URL(sent.url()).pathname
      if (sent.method() === 'PATCH' && path === apiPath) patches.push(path)
    })
    page.on('console', (message) => {
      if (/two children with the same key/i.test(message.text())) duplicateKeyWarnings.push(message.text())
    })
    await page.setViewportSize({ width, height: 960 })
    await page.goto(`studio/controllers/${fixture.id}`)
    const profilePage = page.getByTestId('controller-profile-page')
    await profilePage.getByRole('button', { name: 'IO25', exact: true }).click()
    const move = profilePage.getByRole('button', { name: 'Move to IO34', exact: true })
    await expect(move).toBeVisible()
    await move.scrollIntoViewIfNeeded()
    await capture(page, 'pin-repair-offered')
    const proofDirectory = process.env.PXLBLZ_1301_UI_PROOF_DIR
    if (proofDirectory) await page.screenshot({ path: `${proofDirectory}/1301-${width}-repair.png`, animations: 'disabled' })

    const accepted = page.waitForResponse((response) => (
      response.request().method() === 'PATCH' && new URL(response.url()).pathname === apiPath
    ))
    await move.click()
    expect((await accepted).ok()).toBe(true)
    const readback = await request.get(apiPath)
    expect(readback.ok()).toBe(true)
    expect((await readback.json() as { controller: ControllerProfile }).controller.inputs).toEqual(fixture.inputs)
    legacyInputs = undefined
    await page.reload()
    const moved = profilePage.getByRole('button', { name: 'IO34', exact: true })
    await expect(moved).toBeVisible()
    await moved.scrollIntoViewIfNeeded()
    await expect(page.getByTestId('controller-profile-save-failure')).toHaveCount(0)
    await capture(page, 'pin-repair-applied')

    legacyInputs = fixture.inputs.map((entry) => ({ ...entry, pin: 25 }))
    await page.reload()
    const chips = profilePage.getByRole('button', { name: 'IO25', exact: true })
    await expect(chips).toHaveCount(2)
    await chips.first().click()
    await expect(profilePage.getByText(/uses IO25 for analog input/)).toHaveCount(1)
    await chips.last().click()
    const duplicate = profilePage.getByText('IO25 is assigned to more than one input.', { exact: true })
    await expect(duplicate).toBeVisible()
    await expect(profilePage.getByText(/uses IO25 for analog input/)).toHaveCount(1)
    expect.soft(duplicateKeyWarnings).toEqual([])
    await expect(profilePage.getByRole('button', { name: /^Move to IO/ })).toHaveCount(0)
    expect(patches).toEqual([apiPath])
    await duplicate.scrollIntoViewIfNeeded()
    await capture(page, 'shared-pin-rejected')
    expect(errors).toEqual([])
  })
}

async function expectSavedDelivery(page: Page, finalDuty: number) {
  const { installed, sources } = await page.evaluate(async (ids) => {
    const path = new URL('/PXLBLZ-IDE/src/engine/controllerProviderRegistry.ts', location.origin).href
    const { getControllerProvider } = await import(/* @vite-ignore */ path) as typeof import('../src/engine/controllerProviderRegistry')
    const provider = getControllerProvider()
    const installed = (await provider.listPrograms()).map(({ id }) => id)
    const sources = await Promise.all(ids.map(async (id) => (await provider.readSavedProgram(id))?.sourceCode))
    return { installed, sources }
  }, programIds)
  expect(installed).toEqual(programIds)
  const finalProfile: ControllerProfile = {
    ...profile,
    globalTransforms: [{ ...profile.globalTransforms[0], enabled: true, maxDuty: finalDuty } as ControllerProfile['globalTransforms'][number]],
  }
  expect(sources).toEqual(programs.map(({ binding, source }, index) => index < managed.length
    ? bundleWithPasses(source, {}, controllerProfilePassRecipe(finalProfile, source, binding!)).code
    : source))
  const bytes = await relay(page, 'savedBytes')
  for (const id of programIds.slice(2)) expect(bytes[id]).toBe(savedProgramData[id])
}

for (const [viewport, width] of [['desktop', 1440], ['narrow', 768]] as const) {
  test(`confirmed map absence keeps saved programs current offline at ${viewport} width (#1274)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 950 })
    await seed(page, {
      ...profile,
      lastKnownMapDim: 2,
      lastKnownInstalledMap: { status: 'absent', observedAt: 1 },
    })
    const pane = page.getByTestId('controller-saved-programs-pane')
    await page.getByRole('button', { name: 'Connect a Controller', exact: true }).click()
    await page.getByRole('textbox', { name: 'Controller IP address' }).fill(ip)
    await page.getByTestId('controller-go').click()
    await expect(pane.getByText('2 of 2 up to date', { exact: true })).toBeVisible()
    await relay(page, 'disconnect')
    await expect(pane.getByText(`0 waiting for ${profile.name}`, { exact: true })).toBeVisible()
    expect(await relay(page, 'savedBytes')).toEqual(savedProgramData)
    const directory = process.env.PXLBLZ_RECONCILIATION_PROOF_DIR
    if (directory) await pane.screenshot({ path: `${directory}/1274-${viewport}-offline-current.png`, animations: 'disabled' })
  })

  test(`managed saved programs reconcile through the Controller transport at ${viewport} width (#1274)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 950 })
    await seed(page)
    const runStarts = await observeRunStarts(page)
    const pane = page.getByTestId('controller-saved-programs-pane')
    const pill = page.getByTestId('controller-pill')
    await page.getByRole('button', { name: 'Connect a Controller', exact: true }).click()
    await page.getByRole('textbox', { name: 'Controller IP address' }).fill(ip)
    await page.getByTestId('controller-go').click()
    await expect(pill).toHaveAttribute('data-phase', 'live')
    const capture = async (state: string, line: string | RegExp) => {
      await expect(pane.getByText(line, { exact: true })).toBeVisible()
      if (state === 'rest' || state === 'running') {
        await expect(pane.locator('h2, h3, [aria-live="polite"]')).toHaveText([
          'Saved by PXLBLZ (3)', line, 'Patterns (3)', 'Shows (0)', 'Other Patterns (1)',
        ])
      }
      expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      const directory = process.env.PXLBLZ_RECONCILIATION_PROOF_DIR
      if (directory) await pane.screenshot({ path: `${directory}/1274-${viewport}-${state}.png`, animations: 'disabled' })
      const groupingProof = process.env.PXLBLZ_1277A2_UI_PROOF_DIR
      if (groupingProof && state === 'running' && viewport === 'desktop') {
        await page.screenshot({ path: `${groupingProof}/1277a2-saved-groups-1440-updating.png`, animations: 'disabled' })
      }
    }
    await expect.poll(runStarts).toBe(1)
    await capture('rest', '2 of 2 up to date')
    expect(await relay(page, 'savedBytes')).toEqual(savedProgramData)
    const duty = page.getByRole('slider', { name: 'Power cap duty percent' })
    await relay(page, 'holdSaves')
    await wrapperRadio(page, 'Power limit', 'On').check()
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([first])
    await capture('running', 'Updating 0 of 2')
    await duty.press('ArrowRight')
    await capture('restarted', /Updating .* · restarted/)
    await relay(page, 'releaseSaves')
    await expect(pane.getByText('2 of 2 up to date', { exact: true })).toBeVisible()
    expect(await runStarts()).toBe(2)
    await expectSavedDelivery(page, 0.26)

    await relay(page, 'holdSaves')
    await wrapperRadio(page, 'Power limit', 'Off').check()
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([first])
    await pane.getByRole('button', { name: 'Pause', exact: true }).press('Enter')
    await relay(page, 'acknowledgeSave')
    await capture('paused', 'Paused at 1 of 2')
    await wrapperRadio(page, 'Power limit', 'On').check()
    const savedDuty = page.waitForResponse((response) => {
      if (response.request().method() !== 'PATCH' || !response.url().endsWith(`/api/controllers/${profile.id}`)) return false
      const changes = response.request().postDataJSON() as Partial<ControllerProfile>
      return response.ok() && changes.globalTransforms?.some((transform) => transform.type === 'power-cap' && transform.maxDuty === 0.27) === true
    })
    await duty.press('ArrowRight')
    await savedDuty
    await expect(pane.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled()
    expect(await relay(page, 'waitingSaveIds')).toEqual([])
    expect(await runStarts()).toBe(3)
    await pane.getByRole('button', { name: 'Resume', exact: true }).press('Enter')
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([first])
    await relay(page, 'acknowledgeSave')
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([second])
    const beforeDisconnect = await relay(page, 'savedBytes')
    await relay(page, 'disconnect')
    await capture('waiting', `1 waiting for ${profile.name}`)
    await relay(page, 'reconnect')
    await expect.poll(() => relay(page, 'waitingSaveIds')).toEqual([second])
    await relay(page, 'releaseSaves')
    await expect(pane.getByText('2 of 2 up to date', { exact: true })).toBeVisible()
    expect(await runStarts()).toBe(5)
    expect((await relay(page, 'savedBytes'))[first]).toBe(beforeDisconnect[first])
    await expectSavedDelivery(page, 0.27)

    await relay(page, 'dropProgramLists')
    await wrapperRadio(page, 'Power limit', 'Off').check()
    await capture('not-responding', 'Controller not responding')
    await expect(pill.getByTestId('controller-pill-dot')).toHaveClass(/\bbg-ok\b/)
    await expect(page.getByTestId('controller-bar').getByRole('button', { name: 'Managed Pattern refresh needs attention' }))
      .toHaveClass(/\bbg-red-400\b/)
    await expect(pane.getByText(/Retrying in \d+ s/)).toBeVisible()
  })
}
