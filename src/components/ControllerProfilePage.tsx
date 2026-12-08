import { controllerMacAddress } from '@/engine/controllerIdentity'
import { useEffect, useId, useRef, useState } from 'react'
import type React from 'react'
import { NumberField as UiNumberField } from '@/components/ui/number-field'
import { DraftTextField } from '@/components/ui/draft-text-field'
import { PercentageField as UiPercentageField } from '@/components/ui/percentage-field'
import { ExternalLink, Plus } from 'lucide-react'
import { controlIcon, inlineIcon } from '@/components/iconScale'
import { Button } from '@/components/ui/button'
import {
  CONTROLLER_WRAPPER_TYPES,
  availableAnalogPins,
  controllerInputPinLabel,
  type ControllerBindingTarget,
  type ControllerInput,
  type ControllerProfile,
  type GlobalInputUse,
  type PowerCapTransform,
  type PatternBinding,
} from '@/engine/controllerProfile'
import { TIMING_WRAPPER_NAMES, WRAPPER_TAG_LABELS } from '@/engine/controllerWrapperTags'
import { wrapperChoiceFor, wrapperInputOptions, type WrapperChoice } from '@/engine/controllerWrapperChoice'
import {
  describeControllerInputUses,
  type ControllerBindingPresentation,
  type ControllerInputChip,
} from '@/engine/controllerInputUses'
import { describeControllerPill } from '@/engine/controllerPillView'
import type { ControllerStatusTone } from '@/engine/controllerStatusView'
import type { ProgramListEntry } from '@/engine/PixelblazeConnection'
import {
  LED_CONSTRUCTION_PRESETS,
  findLedConstructionPreset,
  resolveControllerElectricalProfile,
  type ControllerElectricalProfile,
  type ElectricalUnit,
  type LedConstructionPresetId,
} from '@/engine/controllerElectricalProfile'
import type { ControllerPowerEdit } from '@/engine/controllerPowerAuthoring'
import { formatDutyCapPercent } from '@/engine/controllerPanelView'
import { DeckSlider } from './DeckSlider'
import { controllerForProfile } from '@/engine/controllerProfileConnection'
import { selectTransformArtifactInspection } from '@/engine/transformInspection'
import { useControllerStore, type ControllerEntry } from '@/store/controllerStore'
import { useControllerProfileStore } from '@/store/controllerProfileStore'
import { usePatternStore } from '@/store/patternStore'
import { useControllerPanelStore } from '@/store/controllerPanelStore'
import {
  controllerProfileLiveReadKey,
  useControllerProfileLiveStore,
} from '@/store/controllerProfileLiveStore'
import { useMapStore } from '@/store/mapStore'
import { DEMOS } from '@/pixelblaze/stock/patterns'
import {
  describeInstalledMap,
  type InstalledMapPresentation as InstalledMapPresentationView,
} from '@/engine/installedMapObservation'
import {
  InstalledMapPresentation,
  useInstalledMapCandidates,
} from './InstalledMapPresentation'
import { StatusDot, type StatusTone } from './StatusDot'
import { TransformInspectionPanel } from './TransformInspectionPanel'
import { sectionActionButtonClass } from './ControllerProfileHeaderActions'
import { SaveFailureNotice } from '@/components/SaveFailureNotice'

// Hierarchy on this page comes from whitespace, typography, and a section seam,
// never from a box drawn around a row (#772). Fields are rule-under: transparent
// background, hairline bottom border, amber on focus.
const microLabelClass = 'font-mono text-[9px] uppercase tracking-[0.14em] text-zinc-500'
const ruleSelectClass =
  'h-6 w-full min-w-0 appearance-none rounded-none border-0 border-b border-zinc-800 bg-transparent pr-3 font-mono text-xs text-zinc-200 outline-none hover:border-zinc-600 focus:border-live'
// The shared draft fields own their own chrome; scope the rule-under treatment
// to this page instead of changing every editor field in the app.
const ruleFieldWrapClass =
  'min-w-0 [&_input]:h-6 [&_input]:min-w-0 [&_input]:rounded-none [&_input]:border-0 [&_input]:border-b [&_input]:border-zinc-800 [&_input]:bg-transparent [&_input]:px-0 [&_input]:font-mono [&_input]:text-xs [&_input:hover]:border-zinc-600 [&_input:focus]:border-live'
// The bounded percentage field draws its border on the wrapper around the input
// and its slider grip, so the rule-under treatment has to move there instead.
// Size is deliberately absent here: callers set it, and two competing
// arbitrary-variant font sizes would be decided by stylesheet order.
const rulePercentWrapClass =
  'min-w-0 [&_input]:bg-transparent [&_input]:px-0 [&_input]:font-mono '
  + '[&_span>span]:rounded-none [&_span>span]:border-0 [&_span>span]:border-b [&_span>span]:border-zinc-800 [&_span>span]:bg-transparent [&_span>span]:hover:border-zinc-600 [&_span>span]:focus-within:border-live '
  + '[&_span>span>button]:border-l-0 [&_span>span>button]:w-3'
const rulePercentSizeClass = '[&_input]:h-6 [&_input]:text-xs [&_span>span]:h-6'
const EMPTY_CONTROLLER_PROGRAMS: ProgramListEntry[] = []

type SelectOption<T extends string | number> = {
  value: T
  label: string
  disabled?: boolean
}

function formatMaybe(value: string | number | undefined | null, fallback = 'Unknown') {
  return value === undefined || value === null || value === '' ? fallback : String(value)
}

const PROFILE_STATUS_TONE: Record<ControllerStatusTone, StatusTone> = {
  absent: 'absent',
  idle: 'idle',
  pending: 'connecting',
  live: 'ok',
  error: 'error',
}

function profileStatusLabel(entry: ControllerEntry | null) {
  if (!entry) return 'Offline'
  if (entry.phase === 'pending') return 'Trying to connect'
  if (entry.phase === 'error') return 'Connect failed'
  return 'Connected'
}

function targetForKind(kind: ControllerBindingTarget['kind'], current?: ControllerBindingTarget): ControllerBindingTarget {
  if (kind === 'assign-variable') {
    return {
      kind,
      name: current?.name || 'speed',
      min: current?.kind === 'assign-variable' ? current.min : 0,
      max: current?.kind === 'assign-variable' ? current.max : 1,
      ...(current?.kind === 'assign-variable' && current.quantize ? { quantize: current.quantize } : {}),
    }
  }
  return {
    kind,
    name: current?.name || (kind === 'call-function' ? 'beforeRender' : 'sliderSpeed'),
  }
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <span className={microLabelClass}>{children}</span>
}

function RuleField({
  label,
  className = '',
  children,
}: {
  label: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={`grid min-w-0 content-start gap-0.5 ${className}`}>
      <FieldLabel>{label}</FieldLabel>
      {children}
    </div>
  )
}

function stopFieldPropagation(event: React.SyntheticEvent) {
  event.stopPropagation()
}

function TextField({
  value,
  onChange,
  ariaLabel,
  inputClassName,
}: {
  value: string
  onChange: (value: string) => void
  ariaLabel: string
  inputClassName?: string
}) {
  return (
    <DraftTextField
      ariaLabel={ariaLabel}
      value={value}
      onApply={onChange}
      rootProps={{ onClick: stopFieldPropagation, onPointerDown: stopFieldPropagation }}
      inputProps={{ onKeyDown: stopFieldPropagation }}
      className="w-full"
      inputClassName={inputClassName
        ?? 'h-6 w-full min-w-0 rounded-none border-0 border-b border-zinc-800 bg-transparent px-0 font-mono text-xs text-zinc-200 outline-none hover:border-zinc-600 focus:border-live'}
    />
  )
}

function NumberField({
  value,
  onChange,
  ariaLabel,
  min,
  max,
  step = 1,
  placeholder,
}: {
  value?: number
  onChange: (value: number) => void
  ariaLabel: string
  min?: number
  max?: number
  step?: number
  placeholder?: string
}) {
  return (
    <div
      className={ruleFieldWrapClass}
      onClick={stopFieldPropagation}
      onPointerDown={stopFieldPropagation}
      onKeyDown={stopFieldPropagation}
    >
      <UiNumberField
        label={ariaLabel}
        ariaLabel={ariaLabel}
        hideLabel
        variant="editor"
        value={value}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        onChange={onChange}
      />
    </div>
  )
}

function PercentageField({
  value,
  onChange,
  ariaLabel,
  min = 0,
  max = 1,
  step = 0.01,
  sizeClassName = rulePercentSizeClass,
}: {
  value: number
  onChange: (value: number) => void
  ariaLabel: string
  min?: number
  max?: number
  step?: number
  sizeClassName?: string
}) {
  return (
    // [&_input]:w-0 zeroes the draft input's intrinsic width so its flex-1 fill
    // decides the rendered width; without it the field's min-content (~13rem)
    // blows out the narrow stacked-row columns (#685).
    <div
      className={`grow ${rulePercentWrapClass} [&_input]:w-0 ${sizeClassName}`}
      onClick={stopFieldPropagation}
      onPointerDown={stopFieldPropagation}
      onKeyDown={stopFieldPropagation}
    >
      <UiPercentageField
        label={ariaLabel}
        ariaLabel={ariaLabel}
        hideLabel
        variant="editor"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={onChange}
      />
    </div>
  )
}

function SelectField<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled,
}: {
  value: T
  options: SelectOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
  disabled?: boolean
}) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onClick={stopFieldPropagation}
      onPointerDown={stopFieldPropagation}
      onKeyDown={stopFieldPropagation}
      onChange={(event) => {
        const raw = event.target.value
        const sample = options[0]?.value
        onChange((typeof sample === 'number' ? Number(raw) : raw) as T)
      }}
      className={`${ruleSelectClass} disabled:opacity-40`}
    >
      {options.map((option) => (
        <option
          key={String(option.value)}
          value={option.value}
          disabled={option.disabled}
          data-layout-ignore=""
        >
          {option.label}
        </option>
      ))}
    </select>
  )
}

function Section({
  title,
  lede,
  action,
  children,
}: {
  title: string
  lede?: React.ReactNode
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="border-b border-seam px-4 pb-6 pt-7">
      <div className="flex items-baseline gap-3">
        <h2 className="font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-zinc-400">{title}</h2>
        <span className="flex-1" />
        {action}
      </div>
      {lede && <p className="mb-6 mt-2.5 max-w-[62ch] text-xs leading-5 text-zinc-500">{lede}</p>}
      {!lede && <div className="mt-4" />}
      {children}
    </section>
  )
}

function SmallButton({
  label,
  onClick,
  disabled,
  title,
  ariaLabel,
  icon,
  buttonRef,
  expanded,
  danger = false,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  title?: string
  ariaLabel?: string
  icon?: React.ReactNode
  buttonRef?: React.Ref<HTMLButtonElement>
  expanded?: boolean
  danger?: boolean
}) {
  return (
    <Button
      type="button"
      ref={buttonRef}
      size="xs"
      variant="ghost"
      aria-label={ariaLabel}
      aria-expanded={expanded}
      className={danger
        ? 'border border-zinc-700 bg-zinc-900/70 text-xs text-zinc-300 hover:border-red-400/55 hover:bg-red-950/25 hover:text-red-300 disabled:opacity-35'
        : sectionActionButtonClass}
      disabled={disabled}
      onClick={onClick}
      onKeyDown={keepNativeButtonSpace}
      title={title ?? label}
    >
      {icon}
      {label}
    </Button>
  )
}

function keepNativeButtonSpace(event: React.KeyboardEvent<HTMLButtonElement>) {
  // Studio's preview shortcut handles Space at document level. The button
  // still needs its native Space click.
  if (event.code === 'Space') event.stopPropagation()
}

const wrapperOff = { value: 'off', label: 'Off' } as const
const wrapperSlider = { value: 'slider', label: 'Slider' } as const

function WrapperChoiceRow<Choice extends string>({
  name, options, selected, onSelect, supplement,
}: {
  name: string
  options: ReadonlyArray<{ value: Choice; label: string } | null>
  selected: Choice
  onSelect: (choice: Choice) => void
  supplement?: React.ReactNode
}) {
  const nameId = useId()
  return (
    <div className="grid items-start gap-1.5 border-t border-seam/70 py-2 min-[561px]:grid-cols-[6.75rem_minmax(0,1fr)]">
      <span id={nameId} className="text-sm font-medium text-zinc-200 min-[561px]:pt-1">{name}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <div role="radiogroup" aria-labelledby={nameId} className="flex min-w-0 flex-wrap gap-1.5">
          {options.map((option) => option ? (
            <label key={option.value} className="relative shrink-0">
              <input
                className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer opacity-0"
                type="radio"
                name={nameId}
                value={option.value}
                checked={selected === option.value}
                onChange={() => onSelect(option.value)}
              />
              <span
                className={`flex h-7 w-14 cursor-pointer items-center justify-center rounded-md border border-zinc-800 font-mono text-xs text-zinc-400 hover:border-zinc-600 hover:text-zinc-200 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-live min-[561px]:w-[3.875rem] ${
                  option.value === 'off'
                    ? 'peer-checked:border-zinc-600 peer-checked:bg-zinc-900 peer-checked:text-zinc-100'
                    : 'peer-checked:border-live/60 peer-checked:bg-live/5 peer-checked:text-live'
                }`}
              >
                {option.label}
              </span>
            </label>
          ) : <span key="slider-gap" aria-hidden className="w-14 shrink-0 min-[561px]:w-[3.875rem]" />)}
        </div>
        {supplement}
      </div>
    </div>
  )
}

function ProfileStatus({
  profile,
  controller,
  installedMapPresentation,
}: {
  profile: ControllerProfile
  controller: ControllerEntry | null
  installedMapPresentation: InstalledMapPresentationView
}) {
  const status = controller ? describeControllerPill(controller) : null
  const statusTone = status?.tone ? PROFILE_STATUS_TONE[status.tone] : 'absent'
  const firmwareUpdateAvailable = profile.board.firmwareUpdate?.state === 'available'
    && (
      !profile.board.firmwareUpdate.firmwareVersion
      || profile.board.firmwareUpdate.firmwareVersion === profile.board.firmwareVersion
    )
  const installedFirmware = profile.board.firmwareVersion
    ? profile.board.firmwareVersion.startsWith('v')
      ? profile.board.firmwareVersion
      : `v${profile.board.firmwareVersion}`
    : null
  const firmwareAddress = controller?.ip || profile.lastSeenIp
  return (
    <div className="border-b border-seam bg-zinc-950/35 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
        <span className="flex items-center gap-2 font-mono text-zinc-200">
          <StatusDot tone={statusTone} testId="controller-profile-status-dot" />
          {profileStatusLabel(controller)}
        </span>
        <span>
          <FieldLabel>Device</FieldLabel>{' '}
          <span className="text-zinc-300">{formatMaybe(profile.lastKnownDeviceName, 'Unclaimed')}</span>
        </span>
        <span>
          <FieldLabel>IP</FieldLabel>{' '}
          <span className="font-mono text-zinc-300">{controller?.ip ?? formatMaybe(profile.lastSeenIp)}</span>
        </span>
        <span>
          <FieldLabel>MAC</FieldLabel>{' '}
          <span className="font-mono text-zinc-300">{formatMaybe(controllerMacAddress(profile.deviceId), 'Unknown')}</span>
        </span>
        <span>
          <FieldLabel>Pixels</FieldLabel>{' '}
          <span className="font-mono text-zinc-300">{formatMaybe(profile.lastKnownPixelCount)}</span>
        </span>
        <span className="flex min-w-0 max-w-full items-center gap-1">
          <FieldLabel>Map</FieldLabel>
          <InstalledMapPresentation
            presentation={installedMapPresentation}
            className="min-w-0 flex-1 font-mono text-zinc-300"
          />
        </span>
        <span>
          <FieldLabel>Firmware</FieldLabel>{' '}
          <span className="inline-flex items-center gap-1.5 font-mono text-zinc-300">
            {formatMaybe(profile.board.firmwareVersion)}
          </span>
        </span>
      </div>
      {firmwareUpdateAvailable && (
        <div
          role="status"
          className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-y border-amber-400/25 bg-amber-400/[0.04] px-2 py-1.5"
        >
          <div className="min-w-0 leading-tight">
            <div className="font-semibold text-amber-300">Firmware update available</div>
            <div className="mt-0.5 text-[10px] text-zinc-500">
              {installedFirmware ? `${installedFirmware} installed · ` : ''}Settings → Updates
            </div>
          </div>
          {firmwareAddress && (
            <a
              href={`http://${firmwareAddress}/`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200 focus:outline-none focus:underline"
            >
              Open Pixelblaze
              <ExternalLink {...inlineIcon} aria-hidden />
            </a>
          )}
        </div>
      )}
    </div>
  )
}

function formatQuantity(value: number | null, unit: string): string | null {
  return value == null ? null : `${value.toFixed(1)} ${unit}`
}

function milliampsPerAddress(presetId: LedConstructionPresetId): string | null {
  const preset = findLedConstructionPreset(presetId)
  if (!preset) return null
  const milliamps = Math.round((preset.wattsPerAddress / preset.voltageVolts) * 1000)
  return `${milliamps} mA/addr @ ${preset.voltageVolts}V`
}

/** Converted quantities are stored exact; the field shows a rounded value so a
 * unit flip never surfaces raw float noise like 8.333333333333334 (#786). */
function roundForDisplay(value: number): number {
  return Math.round(value * 100) / 100
}

const CONNECT_FOR_COUNT_REASON = 'Connect this Controller to supply its address count.'

/** The section's shared either/or idiom (#786): every branching decision in the
 * Power section — cap source, load source — renders as the same two-option
 * segmented control instead of a label-flipping action button. */
function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onSelect,
}: {
  ariaLabel: string
  value: T
  options: { value: T; label: string; disabled?: boolean; disabledReason?: string }[]
  onSelect: (value: T) => void
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex overflow-hidden rounded-md border border-zinc-800"
    >
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          disabled={option.disabled}
          title={option.disabled ? option.disabledReason : undefined}
          onClick={() => { if (option.value !== value) onSelect(option.value) }}
          className={`px-3 py-1.5 font-mono text-[11px] tracking-wide transition-colors ${
            index > 0 ? 'border-l border-zinc-800' : ''
          } ${
            option.value === value
              ? 'bg-zinc-900 text-zinc-100 shadow-[inset_0_-2px_0_var(--color-live)]'
              : option.disabled
                ? 'cursor-not-allowed text-zinc-700'
                : 'text-zinc-500 hover:text-zinc-300'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

/** Amps/watts as a toggle glued to its value field. The unavailable unit states
 * its reason in a title instead of sitting silently disabled (#786). */
function UnitToggle({
  value,
  voltageKnown,
  onChange,
}: {
  value: ElectricalUnit
  voltageKnown: boolean
  onChange: (unit: ElectricalUnit) => void
}) {
  return (
    <div className="inline-flex shrink-0 overflow-hidden rounded border border-zinc-800">
      {(['amps', 'watts'] as const).map((unit, index) => {
        const disabled = !voltageKnown && unit !== value
        return (
          <button
            key={unit}
            type="button"
            aria-label={unit}
            aria-pressed={unit === value}
            disabled={disabled}
            title={disabled
              ? 'Enter the supply voltage to convert between amps and watts'
              : undefined}
            onClick={() => { if (unit !== value) onChange(unit) }}
            className={`px-1.5 py-0.5 font-mono text-[10px] ${
              index > 0 ? 'border-l border-zinc-800' : ''
            } ${
              unit === value
                ? 'bg-zinc-800 text-zinc-200'
                : disabled
                  ? 'cursor-not-allowed text-zinc-700'
                  : 'text-zinc-500 hover:text-zinc-300'
            }`}
          >
            {unit === 'amps' ? 'A' : 'W'}
          </button>
        )
      })}
    </div>
  )
}

/** Power limit keeps the installation power policy under its Wrapper row.
 * The cap source selects Fixed cap or From load and budget.
 * Both branches share the full-white load block, so a fixed cap can still say
 * what it holds the installation to, and est. draw telemetry always has a model.
 * When Power limit is off the settings collapse to the saved cap summary. */
function PowerSection({
  profile,
  onEdit,
}: {
  profile: ControllerProfile
  onEdit: (edit: ControllerPowerEdit) => void
}) {
  const electricalProfile = profile.electricalProfile
  const pixelCount = profile.lastKnownPixelCount
  const powerCap = profile.globalTransforms.find(
    (transform): transform is PowerCapTransform => transform.type === 'power-cap',
  )
  const resolved = electricalProfile
    ? resolveControllerElectricalProfile(electricalProfile, { pixelCount })
    : null
  const derivedDuty = resolved?.maxDuty ?? null
  const capMode = powerCap?.mode ?? 'direct'
  const capEnabled = powerCap?.enabled ?? false
  const fixedDuty = powerCap?.maxDuty ?? 0

  // The slider commits through the profile store; a drag emits a burst of
  // changes, so the draft value renders live and the edit lands debounced.
  // `set-cap-duty` always forces direct mode, so the pending commit must be
  // cancelled when the user leaves the fixed branch (or it would revert a
  // quick mode switch) and flushed — not discarded — on unmount.
  const [draftDuty, setDraftDuty] = useState<number | null>(null)
  const commitTimerRef = useRef<number | null>(null)
  const pendingDutyRef = useRef<number | null>(null)
  const onEditRef = useRef(onEdit)
  useEffect(() => {
    onEditRef.current = onEdit
  }, [onEdit])
  useEffect(() => {
    return () => {
      if (commitTimerRef.current != null) {
        window.clearTimeout(commitTimerRef.current)
        if (pendingDutyRef.current != null) {
          onEditRef.current({ type: 'set-cap-duty', maxDuty: pendingDutyRef.current })
        }
      }
    }
  }, [])
  const cancelPendingDuty = () => {
    if (commitTimerRef.current != null) window.clearTimeout(commitTimerRef.current)
    commitTimerRef.current = null
    pendingDutyRef.current = null
    setDraftDuty(null)
  }
  const handleDutyChange = (maxDuty: number) => {
    setDraftDuty(maxDuty)
    pendingDutyRef.current = maxDuty
    if (commitTimerRef.current != null) window.clearTimeout(commitTimerRef.current)
    commitTimerRef.current = window.setTimeout(() => {
      commitTimerRef.current = null
      pendingDutyRef.current = null
      onEdit({ type: 'set-cap-duty', maxDuty })
      setDraftDuty(null)
    }, 250)
  }

  const derivedUnavailableReason = !pixelCount
    ? CONNECT_FOR_COUNT_REASON
    : electricalProfile && derivedDuty == null
      ? 'Enter the supply voltage so the budget and full-white load are comparable.'
      : undefined

  const summaryDuty = capMode === 'derived' ? derivedDuty : draftDuty ?? fixedDuty
  const summaryLabel = summaryDuty != null
    ? `${formatDutyCapPercent(summaryDuty)} ${capMode === 'derived' ? 'from the load and budget' : 'fixed cap'}`
    : 'cap from the load and budget'

  return (
    <div>
      <WrapperChoiceRow
        name="Power limit"
        options={[wrapperOff, { value: 'on', label: 'On' }]}
        selected={capEnabled ? 'on' : 'off'}
        onSelect={(choice) => onEdit({ type: 'set-cap-enabled', enabled: choice === 'on' })}
        supplement={<span className="font-mono text-[11.5px] text-zinc-400 max-[560px]:basis-full">{summaryLabel}</span>}
      />
      {capEnabled && (
        <div className="pb-3 pl-[38px] pt-2">
          <div className="mb-5">
            <SegmentedControl
              ariaLabel="Duty cap source"
              value={capMode === 'derived' ? 'derived' : 'fixed'}
              options={[
                { value: 'fixed', label: 'Fixed cap' },
                {
                  value: 'derived',
                  label: 'From load and budget',
                  disabled: derivedUnavailableReason != null,
                  disabledReason: derivedUnavailableReason,
                },
              ]}
              onSelect={(source) => {
                if (source === 'fixed') {
                  onEdit({ type: 'set-cap-mode', mode: 'direct' })
                } else {
                  // A pending slider commit would force direct mode after the
                  // fact; the drag belonged to the branch being left.
                  cancelPendingDuty()
                  if (!electricalProfile) onEdit({ type: 'configure-model' })
                  onEdit({ type: 'set-cap-mode', mode: 'derived' })
                }
              }}
            />
          </div>
          <PowerLoadBlock
            electricalProfile={electricalProfile}
            pixelCount={pixelCount}
            onEdit={onEdit}
          />

          <div className="mt-4 border-t border-zinc-800/80 pt-4">
            {capMode === 'derived' ? (
              <PowerDerivedBranch
                electricalProfile={electricalProfile}
                pixelCount={pixelCount}
                onEdit={onEdit}
              />
            ) : (
              <PowerFixedBranch
                duty={draftDuty ?? fixedDuty}
                resolved={resolved}
                onDutyChange={handleDutyChange}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** The shared full-white load half of the power equation (#786): a construction
 * estimate or a measured installation total, selected with the section's segment
 * idiom. Both cap branches read it — the derived branch for the cap itself, the
 * fixed branch for its equivalence readout — and est. draw telemetry uses it
 * whenever it exists. The Custom preset is gone from the picker: choosing a
 * measured total IS the custom path. */
function PowerLoadBlock({
  electricalProfile,
  pixelCount,
  onEdit,
}: {
  electricalProfile: ControllerElectricalProfile | undefined
  pixelCount: number | undefined
  onEdit: (edit: ControllerPowerEdit) => void
}) {
  const resolved = electricalProfile
    ? resolveControllerElectricalProfile(electricalProfile, { pixelCount })
    : null
  const override = electricalProfile?.loadOverride
  const measured = override != null
  const voltageKnown = resolved?.voltageVolts != null

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <FieldLabel>Full-white load</FieldLabel>
        <SegmentedControl
          ariaLabel="Full-white load source"
          value={measured ? 'measured' : 'estimate'}
          options={[
            { value: 'estimate', label: 'Construction estimate' },
            {
              value: 'measured',
              label: 'Measured total',
              disabled: !pixelCount,
              disabledReason: CONNECT_FOR_COUNT_REASON,
            },
          ]}
          onSelect={(source) => {
            if (source === 'measured') {
              if (!electricalProfile) onEdit({ type: 'configure-model' })
              onEdit({ type: 'enable-load-override' })
            } else if (electricalProfile?.ledPresetId === 'custom') {
              // A legacy custom construction has no preset estimate to return
              // to; returning to the estimate side picks the default preset.
              onEdit({ type: 'set-led-preset', presetId: LED_CONSTRUCTION_PRESETS[0].id })
            } else {
              onEdit({ type: 'disable-load-override' })
            }
          }}
        />
      </div>

      <div className="mt-3 flex flex-wrap items-end gap-x-7 gap-y-3">
        {measured && override ? (
          <>
            <RuleField label="Full-white total" className="flex-[0_1_8rem]">
              <div className="flex items-end gap-2">
                <NumberField
                  ariaLabel="Full-white installation total"
                  min={0.01}
                  step={0.1}
                  value={roundForDisplay(override.fullWhite.value)}
                  onChange={(value) => onEdit({ type: 'set-load-value', value })}
                />
                <UnitToggle
                  value={override.fullWhite.unit}
                  voltageKnown={voltageKnown}
                  onChange={(unit) => onEdit({ type: 'set-load-unit', unit })}
                />
              </div>
            </RuleField>
            <RuleField label="Supply voltage" className="flex-[0_1_8rem]">
              <NumberField
                ariaLabel="Power supply voltage"
                min={0.1}
                step={0.1}
                value={electricalProfile?.voltageOverride ?? resolved?.voltageVolts ?? undefined}
                placeholder="Enter voltage"
                onChange={(voltage) => onEdit({ type: 'set-voltage', voltage })}
              />
              <span className="text-[10px] text-zinc-600">converts amps ↔ watts</span>
            </RuleField>
          </>
        ) : (
          <RuleField label="LED construction" className="max-w-[24rem] flex-[1_1_16rem]">
            <SelectField
              ariaLabel="LED construction preset"
              value={electricalProfile && electricalProfile.ledPresetId !== 'custom'
                ? electricalProfile.ledPresetId
                : ''}
              options={[
                ...(electricalProfile && electricalProfile.ledPresetId !== 'custom'
                  ? []
                  : [{ value: '', label: 'Choose LED construction…', disabled: true }]),
                ...LED_CONSTRUCTION_PRESETS.map((preset) => ({
                  value: preset.id as string,
                  label: preset.label,
                })),
              ]}
              onChange={(presetId) => {
                if (presetId === '') return
                if (!electricalProfile) onEdit({ type: 'configure-model' })
                onEdit({ type: 'set-led-preset', presetId: presetId as LedConstructionPresetId })
              }}
            />
          </RuleField>
        )}
      </div>

      {resolved?.overrideStale && pixelCount && override && (
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-amber-300">
          <span>
            This total was recorded at {override.atPixelCount} addresses; the controller now reports {pixelCount}.
          </span>
          <SmallButton
            label={`Confirm for ${pixelCount}`}
            onClick={() => onEdit({ type: 'confirm-load-address-count' })}
          />
        </div>
      )}

      {!pixelCount && (
        <p className="mt-3 text-xs text-amber-200/85">
          {CONNECT_FOR_COUNT_REASON} PXLBLZ will not invent one.
        </p>
      )}
    </div>
  )
}

/** Fixed-cap branch (#786): a slider — drag it and the equivalence readout moves,
 * which is what teaches what a duty cap means — plus the plain statement of what
 * the cap holds the installation to in watts and amps. */
function PowerFixedBranch({
  duty,
  resolved,
  onDutyChange,
}: {
  duty: number
  resolved: ReturnType<typeof resolveControllerElectricalProfile> | null
  onDutyChange: (maxDuty: number) => void
}) {
  const fullWhite = formatQuantity(resolved?.fullWhiteWatts ?? null, 'W')
    ?? formatQuantity(resolved?.fullWhiteAmps ?? null, 'A')
  const heldWatts = resolved?.fullWhiteWatts != null ? duty * resolved.fullWhiteWatts : null
  const heldAmps = resolved?.fullWhiteAmps != null ? duty * resolved.fullWhiteAmps : null
  const held = [
    formatQuantity(heldWatts, 'W'),
    formatQuantity(heldAmps, 'A'),
  ].filter((quantity): quantity is string => quantity != null)

  return (
    <div>
      <div
        className="max-w-[26rem] font-mono text-xs [&>label>span:first-child]:text-[9px] [&>label>span:first-child]:uppercase [&>label>span:first-child]:tracking-[0.14em] [&>label>span:first-child]:text-zinc-500"
        onClick={stopFieldPropagation}
        onPointerDown={stopFieldPropagation}
        onKeyDown={stopFieldPropagation}
      >
        <DeckSlider
          label="Duty cap"
          ariaLabel="Power cap duty percent"
          value={duty}
          min={0}
          max={1}
          step={0.01}
          presentation="percentage"
          format={formatDutyCapPercent}
          onChange={onDutyChange}
        />
      </div>
      {fullWhite && held.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs text-zinc-400">
          <span>
            {formatDutyCapPercent(duty)} of{' '}
            <b className="font-medium text-zinc-200">{fullWhite}</b> full white
          </span>
          <span className="text-zinc-700">·</span>
          <span>
            holds the installation to about{' '}
            <b className="font-medium text-zinc-200">{held.join(' / ')}</b>
          </span>
        </div>
      ) : (
        <p className="mt-2.5 text-xs text-zinc-500">
          Choose the LED construction or enter a measured total to see what this cap
          holds the installation to.
        </p>
      )}
    </div>
  )
}

/** Derived branch (#786): type the supply budget, read the duty cap the load
 * and budget produce, with the one-line derivation chain underneath. */
function PowerDerivedBranch({
  electricalProfile,
  pixelCount,
  onEdit,
}: {
  electricalProfile: ControllerElectricalProfile | undefined
  pixelCount: number | undefined
  onEdit: (edit: ControllerPowerEdit) => void
}) {
  if (!electricalProfile) return null
  const resolved = resolveControllerElectricalProfile(electricalProfile, { pixelCount })
  const override = electricalProfile.loadOverride

  const chain: React.ReactNode[] = []
  chain.push(pixelCount ? `${pixelCount} addr` : 'addresses unknown')
  if (resolved.physicalLedCount != null && resolved.physicalLedCount !== resolved.pixelCount) {
    chain.push(`${resolved.physicalLedCount} LEDs`)
  }
  if (!override) {
    const perAddress = milliampsPerAddress(electricalProfile.ledPresetId)
    if (perAddress) chain.push(perAddress)
  }
  const fullWhite = formatQuantity(resolved.fullWhiteWatts, 'W') ?? formatQuantity(resolved.fullWhiteAmps, 'A')
  chain.push(
    <>
      <b className="font-medium text-zinc-200">{fullWhite ?? 'unknown'}</b> full white
    </>,
  )
  if (override) chain.push('measured total')
  const budget = formatQuantity(resolved.budgetWatts, 'W') ?? formatQuantity(resolved.budgetAmps, 'A')
  chain.push(
    <>
      <b className="font-medium text-zinc-200">{budget ?? 'unknown'}</b> budget
    </>,
  )

  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-7 gap-y-3">
        <RuleField label="Supply budget" className="flex-[0_1_10rem]">
          <div className="flex items-end gap-2">
            <NumberField
              ariaLabel="Continuous LED supply budget"
              min={0.01}
              step={0.1}
              value={roundForDisplay(electricalProfile.supplyBudget.value)}
              onChange={(value) => onEdit({ type: 'set-supply-value', value })}
            />
            <UnitToggle
              value={electricalProfile.supplyBudget.unit}
              voltageKnown={resolved.voltageVolts != null}
              onChange={(unit) => onEdit({ type: 'set-supply-unit', unit })}
            />
          </div>
        </RuleField>
        <div className="ml-auto text-right">
          <FieldLabel>Duty cap</FieldLabel>
          <span className="mt-0.5 block font-mono text-2xl font-medium leading-tight tracking-tight text-live">
            {resolved.maxDuty != null ? formatDutyCapPercent(resolved.maxDuty) : '—'}
          </span>
        </div>
      </div>

      <div className="mt-3.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs text-zinc-400">
        {chain.map((item, index) => (
          <span key={index} className="flex items-center gap-2.5">
            {index > 0 && <span className="text-zinc-700">·</span>}
            <span>{item}</span>
          </span>
        ))}
        {resolved.maxDuty != null && (
          <span className="flex items-center gap-2.5">
            <span className="text-zinc-700">·</span>
            <span>
              → cap{' '}
              <b className="font-medium text-zinc-200">{formatDutyCapPercent(resolved.maxDuty)}</b>
            </span>
          </span>
        )}
      </div>
    </div>
  )
}

function InputSettings({
  profile, input, chip, panelId, onUpdate, onRemove,
}: {
  profile: ControllerProfile
  input: ControllerInput
  chip: ControllerInputChip
  panelId: string
  onUpdate: (changes: Partial<ControllerInput>) => void
  onRemove: () => void
}) {
  const pinOptions: SelectOption<number>[] = availableAnalogPins(profile, input.id).map((pin) => ({
    value: pin,
    label: controllerInputPinLabel(pin),
  }))
  // A legacy invalid value stays visible, but is not a selectable destination.
  if (!pinOptions.some(({ value }) => value === input.pin)) {
    pinOptions.unshift({ value: input.pin, label: chip.pin, disabled: true })
  }
  return (
    <div id={panelId} role="group" aria-label={`${chip.pin} settings`} className="mt-3 border-t border-seam pt-3">
      <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
        <RuleField label="Pin" className="flex-[0_1_5.5rem]">
          <SelectField
            ariaLabel={`${chip.pin} pin`}
            value={input.pin}
            options={pinOptions}
            onChange={(pin) => onUpdate({ pin })}
          />
        </RuleField>
        <RuleField label="Smoothing" className="flex-[0_1_6.5rem]">
          <PercentageField
            ariaLabel={`${chip.pin} smoothing`}
            min={0} max={1} step={0.01}
            value={input.smoothing}
            onChange={(smoothing) => onUpdate({ smoothing })}
          />
        </RuleField>
        <RuleField label="Fallback" className="flex-[0_1_6.5rem]">
          <PercentageField
            ariaLabel={`${chip.pin} fallback`}
            min={0} max={1} step={0.01}
            value={input.fallback}
            onChange={(fallback) => onUpdate({ fallback })}
          />
        </RuleField>
        <label className="flex h-7 cursor-pointer items-center gap-1.5 text-xs text-zinc-400">
          <input
            type="checkbox"
            aria-label={`${chip.pin} invert`}
            checked={input.invert}
            onChange={(event) => onUpdate({ invert: event.target.checked })}
            className="accent-live"
          />
          Invert
        </label>
        <div className="ml-auto">
          <SmallButton label="Remove" ariaLabel={`Remove ${chip.pin}`} danger onClick={onRemove} />
        </div>
      </div>
      {chip.issues.map(({ path, message, correction }) => (
        <div key={`${path}:${message}`} className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-red-300">
          <span>{message}</span>
          {correction && (
            <button
              type="button"
              onClick={() => onUpdate(correction.change)}
              onKeyDown={keepNativeButtonSpace}
              className="border-b border-live/40 font-mono text-[11.5px] text-live hover:border-live focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-live"
            >
              {correction.label}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

function ControllerInputs({
  profile, chips, addButtonRef, onAdd, onUpdate, onRemove,
}: {
  profile: ControllerProfile
  chips: ControllerInputChip[]
  addButtonRef: React.RefObject<HTMLButtonElement | null>
  onAdd: (pin: number) => void
  onUpdate: (id: string, changes: Partial<ControllerInput>) => void
  onRemove: (id: string) => void
}) {
  const panelId = useId()
  const row = useRef<HTMLDivElement>(null)
  const [disclosure, setDisclosure] = useState<{ inputId: string } | 'add' | null>(null)
  const freePins = availableAnalogPins(profile)
  const adding = disclosure === 'add' && freePins.length > 0
  const openId = typeof disclosure === 'object' ? disclosure?.inputId : undefined
  const chip = chips.find(({ inputId }) => inputId === openId)
  const input = profile.inputs.find(({ id }) => id === openId)
  const focusTrigger = (addRemains = true) => {
    ((addRemains ? addButtonRef.current : null) ?? row.current)?.focus()
  }

  return (
    <Section title="Inputs" lede="Potentiometers wired to the board.">
      <div ref={row} tabIndex={-1} className="flex flex-wrap items-center gap-2 focus:outline-none">
        {chips.map(({ inputId, pin, used }) => {
          const open = inputId === openId
          return (
            <button
              key={inputId}
              type="button"
              aria-expanded={open}
              aria-controls={open ? panelId : undefined}
              aria-description={used ? 'In use' : 'Unused'}
              data-input-used={used}
              onClick={() => setDisclosure(open ? null : { inputId })}
              onKeyDown={keepNativeButtonSpace}
              className={`h-7 rounded-full border px-2.5 font-mono text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-live ${
                used
                  ? 'border-live/40 bg-live/10 text-live hover:border-live'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-500'
              } ${open ? 'outline outline-offset-2 outline-zinc-500' : ''}`}
            >
              {pin}
            </button>
          )
        })}
        {freePins.length > 0 && (
          <SmallButton
            label="Add input"
            buttonRef={addButtonRef}
            expanded={adding}
            icon={<Plus {...controlIcon} aria-hidden />}
            onClick={() => setDisclosure(adding ? null : 'add')}
          />
        )}
      </div>
      {adding && (
        <div role="group" aria-label="Pin for the new input" className="mt-3 flex flex-wrap items-center gap-2 border-t border-seam pt-3">
          <FieldLabel>Pin</FieldLabel>
          {freePins.map((pin) => (
            <SmallButton
              key={pin}
              label={controllerInputPinLabel(pin)}
              onClick={() => {
                focusTrigger(freePins.length > 1)
                setDisclosure(null)
                onAdd(pin)
              }}
            />
          ))}
          <SmallButton label="Cancel" onClick={() => { focusTrigger(); setDisclosure(null) }} />
        </div>
      )}
      {input && chip && (
        <InputSettings
          key={input.id}
          profile={profile}
          input={input}
          chip={chip}
          panelId={panelId}
          onUpdate={(changes) => onUpdate(input.id, changes)}
          onRemove={() => {
            focusTrigger()
            setDisclosure(null)
            onRemove(input.id)
          }}
        />
      )}
    </Section>
  )
}

function PatternBindingRow({
  binding,
  patternOptions,
  inputOptions,
  online,
  presentation,
  onUpdate,
  onRemove,
}: {
  binding: PatternBinding
  patternOptions: SelectOption<string>[]
  inputOptions: SelectOption<string>[]
  online: boolean
  presentation: ControllerBindingPresentation
  onUpdate: (changes: Partial<PatternBinding>) => void
  onRemove: () => void
}) {
  const storedPattern = patternOptions.find((option) => option.value === binding.patternId)
  return (
    <article className="min-w-0 border-b border-seam pb-3 pt-3 first:pt-0">
      <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-3">
        <RuleField label="Pattern" className="flex-[1_1_9rem]">
          <SelectField
            ariaLabel="Binding Pattern"
            value={binding.patternId}
            options={storedPattern
              ? patternOptions
              : [
                  { value: binding.patternId, label: `${binding.patternId} (not installed)` },
                  ...patternOptions,
                ]}
            onChange={(patternId) => onUpdate({ patternId })}
            disabled={!online}
          />
        </RuleField>
        <RuleField label="Target" className="flex-[0_1_9rem]">
          <SelectField
            ariaLabel="Binding target kind"
            value={binding.target.kind}
            options={[
              { value: 'call-exported-slider', label: 'exported slider' },
              { value: 'call-function', label: 'function' },
              { value: 'assign-variable', label: 'variable' },
            ]}
            onChange={(kind) => onUpdate({ target: targetForKind(kind, binding.target) })}
          />
        </RuleField>
        <RuleField label="Name" className="flex-[0_1_9rem]">
          <TextField
            ariaLabel="Binding target name"
            value={binding.target.name}
            onChange={(name) => onUpdate({ target: { ...binding.target, name } })}
          />
        </RuleField>
        {binding.target.kind === 'assign-variable' && (
          <>
            <RuleField label="Min" className="flex-[0_1_5rem]">
              <NumberField
                ariaLabel="Binding minimum"
                value={binding.target.min}
                step={0.01}
                onChange={(min) => {
                  if (binding.target.kind === 'assign-variable') {
                    onUpdate({ target: { ...binding.target, min } })
                  }
                }}
              />
            </RuleField>
            <RuleField label="Max" className="flex-[0_1_5rem]">
              <NumberField
                ariaLabel="Binding maximum"
                value={binding.target.max}
                step={0.01}
                onChange={(max) => {
                  if (binding.target.kind === 'assign-variable') {
                    onUpdate({ target: { ...binding.target, max } })
                  }
                }}
              />
            </RuleField>
            <RuleField label="Quantize" className="flex-[0_1_5rem]">
              <NumberField
                ariaLabel="Binding quantize"
                value={binding.target.quantize ?? 0}
                step={0.01}
                onChange={(quantize) => {
                  if (binding.target.kind === 'assign-variable') {
                    onUpdate({
                      target: {
                        ...binding.target,
                        ...(quantize > 0 ? { quantize } : { quantize: undefined }),
                      },
                    })
                  }
                }}
              />
            </RuleField>
          </>
        )}
        <RuleField label="Input" className="flex-[0_1_5rem]">
          <SelectField
            ariaLabel="Binding input"
            value={binding.inputId}
            options={inputOptions.some(({ value }) => value === binding.inputId)
              ? inputOptions
              : [{ value: binding.inputId, label: binding.inputId, disabled: true }, ...inputOptions]}
            onChange={(inputId) => onUpdate({ inputId })}
          />
        </RuleField>
        {presentation.overrides.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 self-center">
            {presentation.overrides.map((use) => (
              <span key={use} className="font-mono text-xs text-live">
                no {WRAPPER_TAG_LABELS[use === 'hardware-brightness' ? 'bright' : use]}
              </span>
            ))}
          </div>
        )}
        <div className="ml-auto">
          <SmallButton
            label="Remove"
            ariaLabel={`Remove ${storedPattern?.label ?? binding.patternId} binding`}
            danger
            onClick={onRemove}
          />
        </div>
      </div>
      {presentation.issues.map(({ path, message }) => (
        <div key={`${path}:${message}`} className="mt-2 text-xs text-red-300">{message}</div>
      ))}
    </article>
  )
}

function PatternBindingsSection({
  profile, chips, presentations, patternOptions, liveReadKey,
  onAdd, onUpdate, onRemove,
}: {
  profile: ControllerProfile
  chips: ControllerInputChip[]
  presentations: ReadonlyMap<string, ControllerBindingPresentation>
  patternOptions: SelectOption<string>[]
  liveReadKey: string | null
  onAdd: (patternId: string, inputId: string) => void
  onUpdate: (bindingId: string, changes: Partial<PatternBinding>) => void
  onRemove: (bindingId: string) => void
}) {
  const [draft, setDraft] = useState<{ readKey: string; inputId: string } | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const bindingList = useRef<HTMLDivElement>(null)
  const inputOptions = chips.map(({ inputId, pin }) => ({ value: inputId, label: pin }))
  const firstInputId = inputOptions[0]?.value
  const canAdd = liveReadKey !== null && firstInputId !== undefined && patternOptions.length > 0
  const adding = canAdd && draft?.readKey === liveReadKey
  const selectedInputId = (adding && inputOptions.some(({ value }) => value === draft.inputId))
    ? draft.inputId : firstInputId
  const focusBindingTrigger = () => {
    (canAdd ? addButton.current : bindingList.current)?.focus()
  }
  return (
    <Section title="Pattern bindings" lede="One Pattern's own Control on an input.">
      <div ref={bindingList} tabIndex={-1} className="focus:outline-none">
        {profile.patternBindings.map((binding) => (
          <PatternBindingRow
            key={binding.id}
            binding={binding}
            patternOptions={patternOptions}
            inputOptions={inputOptions}
            online={liveReadKey !== null}
            presentation={presentations.get(binding.id) ?? { issues: [], overrides: [] }}
            onUpdate={(changes) => onUpdate(binding.id, changes)}
            onRemove={() => { focusBindingTrigger(); onRemove(binding.id) }}
          />
        ))}
      </div>
      {firstInputId !== undefined && (
        <div className={profile.patternBindings.length ? 'mt-3' : undefined}>
          <SmallButton
            label="Add binding"
            buttonRef={addButton}
            expanded={adding}
            disabled={!canAdd}
            icon={<Plus {...controlIcon} aria-hidden />}
            onClick={() => {
              if (canAdd) setDraft(adding ? null : { readKey: liveReadKey, inputId: firstInputId })
            }}
          />
        </div>
      )}
      {adding && selectedInputId !== undefined && (
        <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-3">
          <RuleField label="Input" className="flex-[0_1_5rem]">
            <SelectField
              ariaLabel="Input for new binding"
              value={selectedInputId}
              options={inputOptions}
              onChange={(inputId) => setDraft({ readKey: liveReadKey, inputId })}
            />
          </RuleField>
          <RuleField label="Pattern" className="flex-[1_1_11rem]">
            <SelectField
              ariaLabel="Pattern for new binding"
              value=""
              options={[{ value: '', label: '—', disabled: true }, ...patternOptions]}
              onChange={(patternId) => {
                if (!patternOptions.some(({ value }) => value === patternId)) return
                focusBindingTrigger()
                setDraft(null)
                onAdd(patternId, selectedInputId)
              }}
            />
          </RuleField>
          <SmallButton label="Cancel" onClick={() => { focusBindingTrigger(); setDraft(null) }} />
        </div>
      )}
    </Section>
  )
}

export function ControllerProfilePage({ profileId }: { profileId: string }) {
  const profiles = useControllerProfileStore((state) => state.profiles)
  const profilesLoaded = useControllerProfileStore((state) => state.profilesLoaded)
  const profileSaveFailures = useControllerProfileStore((state) => state.profileSaveFailures)
  const dismissProfileSaveFailure = useControllerProfileStore((state) => state.dismissProfileSaveFailure)
  const retryProfileSaveFailure = useControllerProfileStore((state) => state.retryProfileSaveFailure)
  const addInput = useControllerProfileStore((state) => state.addInput)
  const updateInput = useControllerProfileStore((state) => state.updateInput)
  const removeInput = useControllerProfileStore((state) => state.removeInput)
  const setWrapperChoice = useControllerProfileStore((state) => state.setWrapperChoice)
  const addInputButton = useRef<HTMLButtonElement>(null)
  const addPatternBinding = useControllerProfileStore((state) => state.addPatternBinding)
  const updatePatternBinding = useControllerProfileStore((state) => state.updatePatternBinding)
  const removePatternBinding = useControllerProfileStore((state) => state.removePatternBinding)
  const editPower = useControllerProfileStore((state) => state.editPower)
  const controllers = useControllerStore((state) => state.controllers)
  const transformArtifacts = useControllerStore((state) => state.lastTransformArtifacts)
  const userPatterns = usePatternStore((state) => state.userPatterns)
  const userMaps = useMapStore((state) => state.userMaps)
  const profile = profiles.find((item) => item.id === profileId)
  const profileController = profile ? controllerForProfile(profile, controllers) : null
  const liveIp = profileController?.phase === 'live' ? profileController.ip : undefined
  const liveEpoch = profileController?.phase === 'live' ? profileController.liveEpoch : undefined
  const controllerPrograms = useControllerPanelStore((state) => (
    liveIp ? state.programsByController[liveIp] ?? EMPTY_CONTROLLER_PROGRAMS : EMPTY_CONTROLLER_PROGRAMS
  ))
  const liveReadKey = liveIp
    ? controllerProfileLiveReadKey({ liveIp, liveEpoch, programs: controllerPrograms })
    : null
  const profileRefreshId = profile?.id
  const syncLiveProfile = useControllerProfileLiveStore((state) => state.syncProfile)
  const clearLiveProfile = useControllerProfileLiveStore((state) => state.clearProfile)
  const liveProfileRead = useControllerProfileLiveStore((state) => (
    profileRefreshId ? state.readsByProfile[profileRefreshId] : undefined
  ))

  useEffect(() => {
    if (profileRefreshId && liveIp) {
      void syncLiveProfile(profileRefreshId, { liveIp, liveEpoch, programs: controllerPrograms })
    } else if (profileRefreshId) {
      clearLiveProfile(profileRefreshId)
    }
  }, [
    clearLiveProfile,
    controllerPrograms,
    liveEpoch,
    liveIp,
    profileRefreshId,
    syncLiveProfile,
  ])

  const installedMapObservation = profile
    ? profileController?.phase === 'live'
      ? profileController.installedMap ?? { status: 'loading' as const }
      : profile.lastKnownInstalledMap
    : undefined
  const installedMapPointCount = installedMapObservation?.status === 'present'
    ? installedMapObservation.pointCount
    : null
  const installedMapCandidates = useInstalledMapCandidates(userMaps, installedMapPointCount)

  if (!profile) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-zinc-500">
        {profilesLoaded ? 'Controller profile not found.' : 'Loading controller profile...'}
      </div>
    )
  }

  const transformArtifact = selectTransformArtifactInspection(
    transformArtifacts,
    profileController?.ip ?? profile.lastSeenIp ?? null,
    null,
  )
  const installedBindingPatternOptions = liveReadKey
    && liveProfileRead?.readKey === liveReadKey
    && liveProfileRead.phase === 'ready'
    ? liveProfileRead.patternChoices.map((choice) => ({ value: choice.patternId, label: choice.name }))
    : []
  const localPatternNameById = new Map<string, string>([
    ...userPatterns.map((pattern) => [pattern.id, pattern.name] as const),
    ...Object.keys(DEMOS).map((name) => [`demo:${name}`, name] as const),
  ])
  const offlineBindingPatternOptions = [...new Set(profile.patternBindings.map((binding) => binding.patternId))]
    .map((patternId) => ({
      value: patternId,
      label: localPatternNameById.get(patternId) ?? `${patternId} (not installed)`,
    }))
  const bindingPatternOptions = liveIp
    ? installedBindingPatternOptions
    : offlineBindingPatternOptions
  const installedMapPresentation = describeInstalledMap({
    observation: installedMapObservation,
    profile,
    candidates: installedMapCandidates,
  })

  const usesView = describeControllerInputUses(profile)
  const inputOptions = wrapperInputOptions(profile)
  const selectWrapper = (use: GlobalInputUse, choice: WrapperChoice) => void setWrapperChoice(profile.id, use, choice)

  return (
    <div data-testid="controller-profile-page" className="h-full overflow-y-auto bg-zinc-950 text-zinc-200">
      {profileSaveFailures.some((failure) => failure.profileId === profile.id) && (
        <SaveFailureNotice
          testId="controller-profile-save-failure"
          message="Couldn't save this Controller change. The edit was reverted."
          onRetry={() => void retryProfileSaveFailure(profile.id)}
          onDismiss={() => dismissProfileSaveFailure(profile.id)}
        />
      )}
      <ProfileStatus
        profile={profile}
        controller={profileController}
        installedMapPresentation={installedMapPresentation}
      />
      {usesView.profileIssues.length > 0 && (
        <div className="border-b border-amber-500/30 bg-amber-950/20 px-4 py-2 text-xs text-amber-200">
          {usesView.profileIssues.map((error) => error.message).join(' ')}
        </div>
      )}
      <ControllerInputs
        key={`inputs-${profile.id}`}
        profile={profile}
        chips={usesView.inputs}
        addButtonRef={addInputButton}
        onAdd={(pin) => void addInput(profile.id, pin)}
        onUpdate={(inputId, changes) => void updateInput(profile.id, inputId, changes)}
        onRemove={(inputId) => void removeInput(profile.id, inputId)}
      />
      <Section
        title="Wrappers"
        lede="Added to every Pattern PXLBLZ saves on this Controller."
      >
        {CONTROLLER_WRAPPER_TYPES.map((type) => (
          <WrapperChoiceRow
            key={type}
            name={TIMING_WRAPPER_NAMES[type]}
            options={[wrapperOff, wrapperSlider, ...inputOptions]}
            selected={wrapperChoiceFor(profile, type)}
            onSelect={(choice) => selectWrapper(type, choice)}
          />
        ))}
        <WrapperChoiceRow
          name="Brightness"
          options={inputOptions.length ? [wrapperOff, null, ...inputOptions] : [wrapperOff]}
          selected={wrapperChoiceFor(profile, 'hardware-brightness')}
          onSelect={(choice) => selectWrapper('hardware-brightness', choice)}
          supplement={inputOptions.length === 0 && (
            <button
              type="button"
              className="h-7 rounded-md border border-dashed border-zinc-700 px-2.5 font-mono text-xs text-zinc-400 hover:border-zinc-500 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-live"
              onKeyDown={keepNativeButtonSpace}
              onClick={() => {
                const trigger = addInputButton.current
                trigger?.focus()
                if (trigger?.getAttribute('aria-expanded') === 'false') trigger.click()
              }}
            >
              Add an input
            </button>
          )}
        />
        {/* Keyed by profile so a pending slider commit (draft + flush-on-unmount)
            can never cross into another profile after rapid navigation. */}
        <PowerSection
          key={profile.id}
          profile={profile}
          onEdit={(edit) => void editPower(profile.id, edit)}
        />
      </Section>
      <PatternBindingsSection
        key={`bindings-${profile.id}`}
        profile={profile}
        chips={usesView.inputs}
        presentations={usesView.bindings}
        patternOptions={bindingPatternOptions}
        liveReadKey={liveReadKey}
        onAdd={(patternId, inputId) => void addPatternBinding(profile.id, patternId, inputId)}
        onUpdate={(bindingId, changes) => void updatePatternBinding(profile.id, bindingId, changes)}
        onRemove={(bindingId) => void removePatternBinding(profile.id, bindingId)}
      />
      <Section title="Last generated artifact">
        <TransformInspectionPanel
          artifact={transformArtifact}
          empty="No profile-enabled push has generated an inspectable artifact for this controller yet."
        />
      </Section>
      {/* Zones are Installation Show setup, not Controller hardware setup, so
          they are no longer edited here. `ControllerProfile.zones` stays
          persisted and stays live in Show compilation; the replacement editing
          surface is tracked as #775. */}
    </div>
  )
}
