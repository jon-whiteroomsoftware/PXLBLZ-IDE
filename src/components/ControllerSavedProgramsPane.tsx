import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Download,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { controlIcon, inlineIcon } from '@/components/iconScale'
import { SavedWrapperPills, WrapperTags } from '@/components/WrapperTag'
import { Button } from '@/components/ui/button'
import { DisabledReasonTip } from '@/components/ui/disabled-reason'
import { IDE_MICROTYPE } from '@/components/ui/ideMicrotype'
import { sectionActionButtonClass } from './ControllerProfileHeaderActions'
import { requestControllerEntryOpen } from '@/components/controllerEntryEvents'
import {
  AlertDialogRoot,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import type { ProgramListEntry } from '@/engine/PixelblazeConnection'
import {
  getControllerBindings,
  getControllerPushRecordsRevision,
  getPushRecords,
  setControllerBindings,
  setPushRecords,
  subscribeControllerPushRecordsRevision,
} from '@/engine/controllerMetadataStorage'
import { removeManagedControllerSavedProgramMetadata } from '@/engine/controllerSavedProgramDeletion'
import {
  controllerPatternBatchNames,
  enterControllerPatternSelection,
  reconcileControllerPatternSelection,
  runControllerPatternBatch,
  toggleAllControllerPatternSelection,
  toggleControllerPatternSelection,
  type ControllerPatternSection,
  type ControllerPatternSelection,
} from '@/engine/controllerPatternBatch'
import { queueControllerDeviceWrite } from '@/engine/controllerDeviceWriteQueue'
import type { ControllerProfile } from '@/engine/controllerProfile'
import { controllerForProfile } from '@/engine/controllerProfileConnection'
import { getControllerProvider } from '@/engine/controllerProviderRegistry'
import {
  describeControllerSavedPrograms,
  resolveControllerSavedPatternStatuses,
  sortControllerSavedPrograms,
  summarizeControllerSavedPatternStatuses,
  type ControllerSavedPatternStatus,
  type ControllerSavedProgramSort,
  type ControllerSavedProgramRow,
  type ControllerSavedProgramsView,
} from '@/engine/controllerSavedPrograms'
import { describeSavedWrapperGroup, savedRowDomId, showsTimingLine, type WrapperTagEvidence } from '@/engine/controllerWrapperTags'
import { artifactHash } from '@/engine/artifactStamp'
import {
  createSavedProgramPatternRecord,
  decideSavedProgramImport,
  type SavedProgramImportDecision,
} from '@/engine/savedProgramImport'
import { newPersonalContentId } from '@/engine/personalContentMetadata'
import { DEMOS } from '@/pixelblaze/stock/patterns'
import { STOCK_SHOW_CATALOGUE } from '@/pixelblaze/stock/showCatalogueV2'
import {
  useControllerStore,
  type ControllerReconciliationState,
} from '@/store/controllerStore'
import {
  ControllerProgramDeletionError,
  useControllerPanelStore,
} from '@/store/controllerPanelStore'
import { usePatternStore } from '@/store/patternStore'
import { useShowStore } from '@/store/showStore'
import { useRouterStore } from '@/store/routerStore'
import {
  controllerSavedProgramsReadKey,
  type ControllerSavedProgramsRead,
  useControllerSavedProgramsLiveStore,
} from '@/store/controllerSavedProgramsLiveStore'

const tableHeadClass = 'border-b border-seam pb-1.5 pr-2 text-left font-mono text-[9px] font-medium uppercase tracking-[0.16em] text-zinc-500'
const EMPTY_CONTROLLER_PROGRAMS: ProgramListEntry[] = []
const tableCellClass = 'border-t border-zinc-900/85 py-1.5 pr-2 align-middle'
const tableClass = 'w-full table-fixed border-collapse text-xs [&_tbody_tr:first-child_td]:border-t-0'
const iconButtonClass = 'inline-flex h-6 w-6 items-center justify-center rounded border border-transparent text-zinc-400 hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:border-transparent disabled:hover:bg-transparent aria-disabled:cursor-not-allowed aria-disabled:opacity-30 aria-disabled:hover:border-transparent aria-disabled:hover:bg-transparent aria-disabled:hover:text-zinc-400'
const actionClusterClass = 'inline-flex items-center justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100'

type SavedProgramsReadStatus = 'offline' | 'loading' | 'ready' | 'error'

type PendingProgramImport = {
  program: ControllerSavedProgramRow
  decision: SavedProgramImportDecision
}

type BatchDeleteProgress = { processed: number; total: number; confirming: boolean }
type BatchDeleteOutcome = {
  deleted: number
  total: number
  failures: string[]
}

type PendingProgramDelete = {
  program: ControllerSavedProgramRow
  controllerId: string
  controllerName: string
  expectedProgramName: string
  liveEpoch: number
  profileId: string
  provider: ReturnType<typeof getControllerProvider>
}

const statusPresentation: Record<ControllerSavedPatternStatus, { title: string; className: string }> = {
  current: {
    title: 'Current: the saved Pattern matches this Controller profile and renderer.',
    className: 'bg-emerald-400',
  },
  stale: {
    title: 'Push again: a code-affecting profile or renderer setting changed since this Pattern was saved.',
    className: 'bg-amber-400',
  },
  unmanaged: {
    title: 'Unknown: no recognized durable profile signature is available for this saved Pattern.',
    className: 'bg-zinc-600',
  },
  queued: {
    title: 'Queued: waiting to sync with this Controller profile.',
    className: 'animate-pulse bg-zinc-500',
  },
  updating: {
    title: 'Syncing: updating this saved Pattern for the Controller profile.',
    className: 'animate-pulse bg-amber-400',
  },
  failed: {
    title: 'Failed: PXLBLZ could not update this saved Pattern.',
    className: 'bg-red-500',
  },
}

function PatternStatusDot({ status }: { status: ControllerSavedPatternStatus }) {
  const presentation = statusPresentation[status]
  return (
    <span
      title={presentation.title}
      aria-label={presentation.title}
      className="inline-flex h-4 items-center"
    >
      <span aria-hidden className={`size-2 rounded-full ${presentation.className}`} />
    </span>
  )
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs leading-5 text-zinc-500">
      {children}
    </p>
  )
}

function SavedProgramSourceNote({ program }: { program: ControllerSavedProgramRow }) {
  if (program.kind === 'foreign') return null
  const available = program.routeId !== null
  if (program.sourceKind === 'show') {
    const output = `Show output${program.showOutputContract
      ? ` · ${program.showOutputContract.kind === 'installation'
        ? `Installation · ${program.showOutputContract.pixelCount} px`
        : 'Portable 2D'}`
      : ''}`
    return (
      <>
        <span className="block truncate text-[10px] text-zinc-500">{output}</span>
        {!available && (
          <span className="block text-[10px] text-amber-400/65">Source Show unavailable</span>
        )}
      </>
    )
  }
  if (available) return null
  return (
    <span className="block text-[10px] text-amber-400/65">Source Pattern unavailable</span>
  )
}

function SavedProgramNameCell({
  program,
  running,
  onOpen,
}: {
  program: ControllerSavedProgramRow
  running: boolean
  onOpen: (routeId: string) => void
}) {
  const title = [
    program.name,
    `Program id ${program.programId}`,
    ...(program.deviceName !== program.name
      ? [`On the Controller as “${program.deviceName}”`]
      : []),
  ].join('\n')
  const canOpen = program.kind === 'owned'
    && program.routeId !== null
  const nameClass = `block max-w-full truncate text-left font-sans leading-snug ${running
    ? 'font-medium text-amber-300'
    : program.kind === 'owned'
      ? 'font-medium text-live/90'
      : 'text-zinc-500'}`

  return (
    <td className={`${tableCellClass} overflow-hidden`}>
      <span className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden={running ? undefined : true}
          aria-label={running ? 'Running now' : undefined}
          title={running ? 'Running now' : undefined}
          className={`size-1.5 shrink-0 rounded-full ${running
            ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,.8)]'
            : 'bg-transparent'}`}
        />
        <span className="min-w-0">
          {canOpen ? (
            <button
              type="button"
              title={title}
              className={`${nameClass} transition-colors hover:text-amber-300`}
              onClick={() => onOpen(program.routeId!)}
            >
              {program.name}
            </button>
          ) : (
            <span title={title} className={nameClass}>{program.name}</span>
          )}
          <SavedProgramSourceNote program={program} />
        </span>
      </span>
    </td>
  )
}

function ManagedPatternReconciliation({
  profile,
  connected,
  reconciliation,
  settlingPass,
  statuses,
  onPause,
  onResume,
  onRetry,
}: {
  profile: ControllerProfile
  connected: boolean
  reconciliation?: ControllerReconciliationState
  settlingPass: boolean
  /** The same per-program status projection the inventory rows render (#874). */
  statuses: Readonly<Record<string, ControllerSavedPatternStatus>>
  onPause: () => void
  onResume: () => void
  onRetry: () => void
}) {
  const phase = reconciliation?.phase ?? 'idle'
  // Every Save receipt invalidates the inventory's freshness read. That read
  // still owns the rows, but the captured plan owns progress until it settles.
  const pass = connected && reconciliation?.planCaptured && (phase === 'running' || settlingPass)
    ? reconciliation
    : undefined
  const summary = summarizeControllerSavedPatternStatuses(pass
    ? Object.fromEntries(pass.programs.map(({ programId, state }) => [programId, state]))
    : statuses)
  const { stale, updating, queued, failed, unmanaged } = summary
  const current = pass?.completedCount ?? summary.current
  const total = pass?.managedCount ?? summary.total - unmanaged
  const waiting = total - current
  const stalled = phase === 'not-responding'
  const offline = !connected
  const paused = connected && reconciliation?.paused === true && updating === 0
  const running = connected && phase === 'running' && !paused
  const showProgress = (offline && waiting > 0) || running || settlingPass || paused || phase === 'attention' || stalled
  let progress = `${current} of ${total} up to date`
  if (offline) progress = `${waiting} waiting for ${profile.name}`
  else if (paused && waiting > 0) progress = `Paused at ${current} of ${total}`
  else if (running || settlingPass) progress = `Updating ${current} of ${total}${reconciliation?.restarted ? ' · restarted' : ''}`
  const retryAt = stalled ? reconciliation?.retryAt : undefined
  const [retryClock, setRetryClock] = useState(() => Date.now())
  useEffect(() => {
    if (retryAt === undefined) return
    const now = () => setRetryClock(Date.now())
    const start = setTimeout(now, 0)
    const tick = setInterval(now, 1_000)
    return () => {
      clearTimeout(start)
      clearInterval(tick)
    }
  }, [retryAt])
  const width = (count: number) => ({ width: `${(count / Math.max(total, 1)) * 100}%` })

  return (
    <div className="mb-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {showProgress && (
          <div
            aria-label="Managed Pattern refresh progress"
            className="flex h-1.5 min-w-10 flex-1 overflow-hidden rounded-full bg-zinc-900"
          >
            <span className="sr-only">
              {current} current, {stale} to push again, {updating} updating, {queued} queued, {failed} failed
              {unmanaged > 0 ? `, ${unmanaged} unknown` : ''}
            </span>
            {current > 0 && <span className="bg-emerald-500" style={width(current)} />}
            {stale > 0 && <span className="bg-amber-400/70" style={width(stale)} />}
            {updating > 0 && <span className="animate-pulse bg-amber-400" style={width(updating)} />}
            {queued > 0 && <span className="bg-zinc-700" style={width(queued)} />}
            {failed > 0 && <span className="bg-red-500" style={width(failed)} />}
          </div>
        )}
        <span aria-live="polite" className="min-w-0 break-words text-xs text-zinc-200">{progress}</span>
        {(running || paused) && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={running && reconciliation?.paused === true}
            onClick={paused ? onResume : onPause}
          >
            {paused ? 'Resume' : 'Pause'}
          </Button>
        )}
        {phase === 'attention' && connected && !paused && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={`h-5 bg-red-950/30 px-1.5 text-red-300 hover:bg-red-950/60 ${IDE_MICROTYPE.required.sizeClassName}`}
            onClick={onRetry}
          >
            Retry failed updates
          </Button>
        )}
      </div>
      {stalled && (
        <div role="status" className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-amber-300">
          <span>Controller not responding</span>
          {retryAt === undefined ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-5 bg-amber-950/30 px-2 text-amber-200 hover:bg-amber-950/60"
              onClick={onRetry}
            >
              Retry
            </Button>
          ) : (
            <span className="text-zinc-400">Retrying in {Math.max(0, Math.ceil((retryAt - retryClock) / 1_000))} s</span>
          )}
        </div>
      )}
    </div>
  )
}

function ImportProgramDialog({
  pending,
  busy,
  onCancel,
  onConfirm,
}: {
  pending: PendingProgramImport | null
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  if (!pending) return null
  const { decision } = pending
  const title = decision.kind === 'open-existing'
    ? 'Open matching Studio pattern?'
    : decision.kind === 'unavailable'
      ? 'Pattern cannot be imported'
      : decision.ownership === 'ide-owned'
        ? 'Restore Studio pattern?'
        : 'Import controller pattern?'
  const description = decision.kind === 'open-existing'
    ? `This Controller Pattern was saved from "${decision.name}", which still exists in Studio.`
    : decision.kind === 'unavailable'
      ? decision.reason
      : decision.ownership === 'ide-owned'
        ? 'Recovered source and Studio identity from the saved artifact.'
        : 'The Controller Pattern contains source but no PXLBLZ ownership stamp. A new Studio Pattern will be created.'
  const actionLabel = decision.kind === 'open-existing'
    ? 'Open pattern'
    : decision.kind === 'unavailable'
      ? 'Close'
      : decision.ownership === 'ide-owned'
        ? 'Restore pattern'
        : 'Import pattern'

  return (
    <AlertDialogRoot open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <AlertDialogContent>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        <div className="rounded border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs">
          <div className="font-medium text-zinc-200">{decision.name}</div>
          {decision.kind === 'create' && (
            <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10px] uppercase tracking-wide text-zinc-500">
              <span className="border border-zinc-700/80 px-1.5 py-0.5">Name · {decision.fieldSources.name}</span>
              <span className="border border-zinc-700/80 px-1.5 py-0.5">Source · {decision.fieldSources.source}</span>
              <span className="border border-zinc-700/80 px-1.5 py-0.5">Studio id · {decision.fieldSources.id}</span>
            </div>
          )}
        </div>
        <AlertDialogFooter>
          {decision.kind !== 'unavailable' && (
            <AlertDialogCancel disabled={busy} onClick={onCancel}>Cancel</AlertDialogCancel>
          )}
          <AlertDialogAction disabled={busy} onClick={decision.kind === 'unavailable' ? onCancel : onConfirm}>
            {busy ? 'Saving…' : actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialogRoot>
  )
}

const patternCount = (count: number) => `${count} Pattern${count === 1 ? '' : 's'}`

/** Bulk delete confirmation (#1218) with determinate progress and a finished
 * state that names every Pattern the Controller still lists (#1266). */
function BatchDeleteDialog({
  targets,
  busy,
  progress,
  outcome,
  onCancel,
  onConfirm,
}: {
  targets: readonly PendingProgramDelete[]
  busy: boolean
  progress: BatchDeleteProgress | null
  outcome: BatchDeleteOutcome | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const controllerName = targets[0].controllerName
  return (
    <AlertDialogRoot open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <AlertDialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col" onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}>
        {outcome ? (
          <>
            <AlertDialogTitle>
              {outcome.failures.length > 0
                ? `Deleted ${outcome.deleted} of ${patternCount(outcome.total)} from ${controllerName}`
                : `Deleted ${patternCount(outcome.deleted)} from ${controllerName}`}
            </AlertDialogTitle>
            {outcome.failures.length > 0 && (
              <ul role="alert" className="mt-3 min-h-0 space-y-1 overflow-y-auto border border-red-500/30 bg-red-950/20 px-2.5 py-2 text-xs text-red-200">
                {outcome.failures.map((failure, index) => <li key={index}>{failure}</li>)}
              </ul>
            )}
            <AlertDialogFooter>
              <AlertDialogAction onClick={onCancel}>Close</AlertDialogAction>
            </AlertDialogFooter>
          </>
        ) : (
          <>
            <AlertDialogTitle>Delete {patternCount(targets.length)} from {controllerName}?</AlertDialogTitle>
            <AlertDialogDescription>{targets[0].program.kind === 'owned'
              ? 'This removes the saved Patterns from the Controller. The Studio Pattern is not deleted; Save sends it again.'
              : 'This removes the Patterns from the Controller. PXLBLZ holds no copy of them — Import first if you want to keep the source.'}</AlertDialogDescription>
            <ul className="my-3 space-y-1 text-xs text-zinc-300">{controllerPatternBatchNames(targets.map(({ program }) => ({ id: program.programId, name: program.name }))).map((name, index) => <li key={index}>{name}</li>)}</ul>
            {busy && progress && (
              <div className="mb-3">
                <div
                  role="progressbar"
                  aria-label="Deleting Patterns"
                  aria-valuemin={0}
                  aria-valuemax={progress.total}
                  aria-valuenow={progress.processed}
                  aria-valuetext={`${progress.processed} of ${progress.total}`}
                  className="h-1.5 w-full overflow-hidden bg-zinc-800"
                >
                  <div className="h-full bg-red-400 transition-[width] duration-150" style={{ width: `${(progress.processed / progress.total) * 100}%` }} />
                </div>
                <div className="mt-1 text-xs tabular-nums text-zinc-400">{progress.processed} of {progress.total}</div>
              </div>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} onClick={onCancel}>Cancel</AlertDialogCancel>
              <AlertDialogAction disabled={busy} className="border-red-500/70 text-red-300 hover:bg-red-950/40"
                onClick={(event) => { event.preventDefault(); onConfirm() }}>
                {busy ? (progress?.confirming ? 'Confirming…' : 'Deleting…') : `Delete ${targets.length} from Controller`}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialogRoot>
  )
}

function DeleteProgramDialog({
  pending,
  controllerName,
  busy,
  blockedReason,
  error,
  canReauthorize,
  onCancel,
  onConfirm,
  onReauthorize,
}: {
  pending: PendingProgramDelete | null
  controllerName: string
  busy: boolean
  blockedReason: string | null
  error: string | null
  canReauthorize: boolean
  onCancel: () => void
  onConfirm: () => void
  onReauthorize: () => void
}) {
  if (!pending) return null
  const { program } = pending
  const description = program.kind === 'owned'
    ? 'This removes the saved Pattern from the Controller. The Studio Pattern is not deleted; Save sends it again.'
    : 'This removes the Pattern from the Controller. PXLBLZ holds no copy of it — Import first if you want to keep the source.'
  const reauthorizing = canReauthorize && blockedReason !== null

  return (
    <AlertDialogRoot open onOpenChange={(open) => { if (!open && !busy) onCancel() }}>
      <AlertDialogContent onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}>
        <AlertDialogTitle>Delete “{program.name}” from {controllerName}?</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        <div className="mt-3 rounded border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-400">
          Program id <span className="font-mono text-zinc-200">{program.programId}</span>
        </div>
        {blockedReason && (
          <div className="mt-3 border border-amber-500/30 bg-amber-950/20 px-2.5 py-2 text-xs text-amber-200">
            {blockedReason}
          </div>
        )}
        {error && (
          <div role="alert" className="mt-3 border border-red-500/30 bg-red-950/20 px-2.5 py-2 text-xs text-red-200">
            {error}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} onClick={onCancel}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || (blockedReason !== null && !reauthorizing)}
            className="border-red-500/70 text-red-300 hover:bg-red-950/40"
            onClick={(event) => {
              event.preventDefault()
              if (reauthorizing) onReauthorize()
              else onConfirm()
            }}
          >
            {busy
              ? 'Deleting…'
              : reauthorizing
                ? 'Recheck Controller'
                : error
                  ? 'Retry delete'
                  : 'Delete from Controller'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialogRoot>
  )
}

function SavedProgramRowActions({
  program,
  running,
  disabled,
  importing,
  activating,
  onRun,
  onImport,
  onDelete,
  deleteDisabledReason,
  selecting = false,
}: {
  program: ControllerSavedProgramRow
  running: boolean
  disabled: boolean
  importing: boolean
  activating: boolean
  onRun: (program: ControllerSavedProgramRow) => void
  onImport?: (program: ControllerSavedProgramRow) => void
  onDelete: (program: ControllerSavedProgramRow) => void
  deleteDisabledReason: string | null
  selecting?: boolean
}) {
  // The disabled reason stays reachable by mouse, keyboard, and assistive tech
  // (#871): the control keeps focus with `aria-disabled` and describes itself
  // through the shared tip instead of a mouse-only title on an inert button.
  const deleteReasonId = useId()
  const deleteBlocked = deleteDisabledReason !== null
  return (
    <span className={selecting ? 'inline-flex items-center justify-end gap-0.5'
      : `${actionClusterClass}${program.kind === 'owned' ? ' [@media(hover:none)]:opacity-100' : ''}`}>
      <button
        type="button"
        className={iconButtonClass}
        aria-label={`Run ${program.name} on the Controller`}
        title={running ? 'Running now' : 'Run on the Controller (switches the running Pattern)'}
        disabled={disabled || running}
        onClick={() => onRun(program)}
      >
        {activating
          ? <RefreshCw {...controlIcon} className="animate-spin" aria-hidden />
          : <Play {...controlIcon} aria-hidden className={running ? 'text-emerald-400' : undefined} />}
      </button>
      {onImport && !selecting && (
        <button
          type="button"
          className={iconButtonClass}
          aria-label={`Import ${program.name}`}
          title={importing ? 'Reading…' : 'Import into Studio'}
          disabled={disabled}
          onClick={() => onImport(program)}
        >
          {importing
            ? <RefreshCw {...controlIcon} className="animate-spin" aria-hidden />
            : <Download {...controlIcon} aria-hidden />}
        </button>
      )}
      {!selecting && <span className="relative inline-flex">
        <button
          type="button"
          className={`${iconButtonClass} hover:text-red-300`}
          aria-label={`Delete ${program.name} from the Controller`}
          title={deleteBlocked ? undefined : 'Delete from the Controller'}
          disabled={disabled}
          aria-disabled={deleteBlocked || undefined}
          aria-describedby={deleteBlocked ? deleteReasonId : undefined}
          onClick={() => { if (!deleteBlocked) onDelete(program) }}
        >
          <Trash2 {...controlIcon} aria-hidden />
        </button>
        {deleteBlocked && (
          <DisabledReasonTip id={deleteReasonId}>{deleteDisabledReason}</DisabledReasonTip>
        )}
      </span>}
    </span>
  )
}

function SortableTableHead({
  field,
  label,
  sort,
  onSort,
  labelClassName = '',
  compact = false,
}: {
  field: ControllerSavedProgramSort['field']
  label: string
  sort: ControllerSavedProgramSort
  onSort: (field: ControllerSavedProgramSort['field']) => void
  labelClassName?: string
  compact?: boolean
}) {
  const active = sort.field === field
  return (
    <th className={tableHeadClass} aria-sort={active ? sort.direction : 'none'}>
      <button
        type="button"
        className={`inline-flex items-center gap-1 rounded-sm text-left hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-live/60 ${compact ? 'h-5 w-5 justify-center' : ''}`}
        onClick={() => onSort(field)}
      >
        <span className={labelClassName}>{label}</span>
        {compact && !active && (
          <span
            data-testid="controller-status-sort-target"
            aria-hidden
            className="size-2 rounded-full border border-zinc-600"
          />
        )}
        {active && (sort.direction === 'ascending'
          ? <ChevronUp {...inlineIcon} aria-hidden />
          : <ChevronDown {...inlineIcon} aria-hidden />)}
      </button>
    </th>
  )
}

type SavedProgramGroup = ControllerSavedProgramRow['sourceKind']
type SavedWrapperGroups = Record<SavedProgramGroup, ReturnType<typeof describeSavedWrapperGroup>>

function SavedProgramsInventory({
  status,
  programs,
  managedProgress,
  profile,
  wrapperGroups,
  statuses,
  hasSnapshot,
  activeProgramId,
  activeProgramKnown,
  activatingProgramId,
  selection,
  eligibleIds,
  batchBusy,
  onEnterSelection,
  onDone,
  onToggle,
  onToggleAll,
  onBatchDelete,
  onBatchImport,
  onOpen,
  onRun,
  onImport,
  onDelete,
  importingProgramId,
  deletingProgramId,
  error,
}: {
  status: SavedProgramsReadStatus
  programs: ControllerSavedProgramsView
  managedProgress: ReactNode
  profile: ControllerProfile
  wrapperGroups: SavedWrapperGroups
  /** Effective status per program id, shared with the aggregate summary (#874). */
  statuses: Readonly<Record<string, ControllerSavedPatternStatus>>
  hasSnapshot: boolean
  activeProgramId: string | undefined
  activeProgramKnown: boolean
  activatingProgramId: string | null
  selection: ControllerPatternSelection
  eligibleIds: readonly string[]
  batchBusy: boolean
  onEnterSelection: (section: ControllerPatternSection) => void
  onDone: () => void
  onToggle: (id: string) => void
  onToggleAll: () => void
  onBatchDelete: () => void
  onBatchImport: () => void
  onOpen: (routeId: string) => void
  onRun: (program: ControllerSavedProgramRow) => void
  onImport: (program: ControllerSavedProgramRow) => void
  onDelete: (program: ControllerSavedProgramRow) => void
  importingProgramId: string | null
  deletingProgramId: string | null
  error: string | null
}) {
  const [sort, setSort] = useState<ControllerSavedProgramSort>({
    field: 'pattern',
    direction: 'ascending',
  })
  const groupHeadingId = useId()
  const presentedPrograms = sortControllerSavedPrograms(programs, sort, statuses)
  const showInventory = status === 'ready' || (status === 'loading' && hasSnapshot)
  const showCachedPills = !showInventory && (status === 'offline' || status === 'loading')
    && (wrapperGroups.pattern.pills.length > 0 || wrapperGroups.show.pills.length > 0)
  const ownedCount = showCachedPills
    ? wrapperGroups.pattern.differencesByProgramId.size + wrapperGroups.show.differencesByProgramId.size
    : presentedPrograms.owned.length
  const statusFor = (program: ControllerSavedProgramRow): ControllerSavedPatternStatus => (
    statuses[program.programId] ?? program.freshness
  )
  const updateSort = (field: ControllerSavedProgramSort['field']) => setSort((current) => ({
    field,
    direction: current.field === field && current.direction === 'ascending' ? 'descending' : 'ascending',
  }))
  const writesBusy = importingProgramId !== null
    || deletingProgramId !== null
    || batchBusy
  const actionsBusy = activatingProgramId !== null || writesBusy
  const selectingSaved = selection.section === 'saved'
  const allCheckbox = (section: ControllerPatternSection) => (
    <input type="checkbox" className="accent-live" aria-label={`Select all ${section === 'saved' ? 'Saved PXLBLZ Patterns' : 'Other Patterns'}`}
      checked={eligibleIds.length > 0 && selection.selectedIds.length === eligibleIds.length}
      ref={(node) => { if (node) node.indeterminate = selection.selectedIds.length > 0 && selection.selectedIds.length < eligibleIds.length }}
      disabled={writesBusy || eligibleIds.length === 0} onChange={onToggleAll} />
  )
  const sectionControls = (section: ControllerPatternSection, count: number) => (
    selection.section !== section ? (
      <Button type="button" size="xs" variant="ghost" className={sectionActionButtonClass}
        aria-label={`Select ${section === 'saved' ? 'Saved PXLBLZ Patterns' : 'Other Patterns'}`}
        disabled={writesBusy || !showInventory || count === 0}
        onClick={() => onEnterSelection(section)}>Select</Button>
    ) : (
      <div className={`flex flex-1 flex-wrap items-center justify-between gap-1.5${section === 'saved' ? ' basis-full' : ''}`}>
        <div className="flex items-center gap-2">
          {section === 'saved' && allCheckbox('saved')}
          <span className="font-mono text-[11px] text-live" role="status">{selection.selectedIds.length} of {count} selected</span>
        </div>
        <div className="flex items-center gap-1.5">
        {section === 'other' && <Button type="button" size="xs" variant="ghost" className={sectionActionButtonClass}
          disabled={actionsBusy || selection.selectedIds.length === 0} onClick={onBatchImport}>{importingProgramId !== null ? 'Importing…' : 'Import'}</Button>}
        <Button type="button" size="xs" variant="ghost" className={sectionActionButtonClass}
          disabled={actionsBusy || selection.selectedIds.length === 0} onClick={onBatchDelete}>Delete</Button>
        <Button type="button" size="xs" variant="ghost" className={sectionActionButtonClass}
          disabled={batchBusy} onClick={onDone}>Done</Button>
        </div>
      </div>
    )
  )
  const selectionCheckbox = (program: ControllerSavedProgramRow, reason: string | null) => (
    <td className={`${tableCellClass} w-7`}>
      <input type="checkbox" className="accent-live" aria-label={`Select ${program.name}`} title={reason ?? undefined}
        checked={selection.selectedIds.includes(program.programId)}
        disabled={writesBusy || !eligibleIds.includes(program.programId)}
        onChange={() => onToggle(program.programId)} />
    </td>
  )
  const ownedGroup = (sourceKind: SavedProgramGroup) => {
    const { pills, differencesByProgramId } = wrapperGroups[sourceKind]
    if (!showInventory && pills.length === 0) return null
    const rows = showInventory ? presentedPrograms.owned.filter((program) => program.sourceKind === sourceKind) : []
    const label = sourceKind === 'pattern' ? 'Pattern' : 'Show'
    const timingLine = sourceKind === 'show' ? showsTimingLine(profile, rows.length) : null
    const headingId = `${groupHeadingId}-${sourceKind}`
    return (
      <section className="mt-3" aria-labelledby={headingId}>
        <h3 id={headingId} className="mb-1.5 font-mono text-xs font-medium text-zinc-300">
          {label}s <span className="text-zinc-500">({differencesByProgramId.size})</span>
        </h3>
        <SavedWrapperPills pills={pills} />
        {timingLine && <p className="mb-2 text-xs text-zinc-500">{timingLine}</p>}
        {rows.length > 0 && <table className={tableClass} aria-label={`${label}s`}>
          <colgroup>
            {selectingSaved && <col className="w-7" />}
            <col />
            <col />
            <col className="w-7" />
            <col className={selectingSaved ? 'w-8' : 'w-[3.625rem]'} />
          </colgroup>
          <thead>
            <tr>
              {selectingSaved && <td className={`${tableHeadClass} w-7`} />}
              <SortableTableHead field="pattern" label={label} sort={sort} onSort={updateSort} />
              <th className={tableHeadClass}>Profile</th>
              <SortableTableHead
                field="status"
                label="Status"
                labelClassName="sr-only"
                compact
                sort={sort}
                onSort={updateSort}
              />
              <th className={`${tableHeadClass} text-right`}><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((program) => {
              const differences = differencesByProgramId.get(program.programId)
              const running = program.programId === activeProgramId
              const deleteDisabledReason = !activeProgramKnown || program.programId === activatingProgramId
                ? 'Waiting to confirm the running Pattern'
                : running
                  ? 'Running now — switch to another Pattern first'
                  : null
              return (
                <tr
                  key={program.programId}
                  id={savedRowDomId(program.programId)}
                  className={`group ${selection.selectedIds.includes(program.programId) ? 'bg-live/[0.05]' : running ? 'bg-emerald-500/[0.04]' : ''}`}
                >
                  {selectingSaved && selectionCheckbox(program, deleteDisabledReason)}
                  <SavedProgramNameCell
                    program={program}
                    running={running}
                    onOpen={onOpen}
                  />
                  <td className={tableCellClass}>
                    {differences?.length ? <WrapperTags tags={differences} /> : null}
                  </td>
                  <td className={tableCellClass}>
                    <PatternStatusDot status={statusFor(program)} />
                  </td>
                  <td className={`${tableCellClass} text-right`}>
                    <SavedProgramRowActions
                      program={program}
                      running={running}
                      disabled={actionsBusy}
                      activating={activatingProgramId === program.programId}
                      importing={false}
                      onRun={onRun}
                      onDelete={onDelete}
                      deleteDisabledReason={deleteDisabledReason}
                      selecting={selectingSaved}
                    />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>}
      </section>
    )
  }
  return (
    <section className="border-b border-seam px-4 py-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-mono text-xs font-semibold uppercase tracking-wide text-zinc-300">
          Saved by PXLBLZ <span className="text-zinc-500">({ownedCount})</span>
        </h2>
        {sectionControls('saved', presentedPrograms.owned.length)}
      </div>
      {managedProgress}
      {error && (
        <div role="alert" className="mb-2 whitespace-pre-line border border-red-500/30 bg-red-950/20 px-2.5 py-2 text-[11px] text-red-200">
          {error}
        </div>
      )}
      {status === 'offline' ? (
        <EmptyState>
          {!showCachedPills && 'Nothing to show while offline. '}
          <button
            type="button"
            onClick={requestControllerEntryOpen}
            className="border-b border-live/40 font-mono text-[11.5px] text-live transition-colors hover:border-live hover:text-amber-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-live/70"
          >
            Connect this Controller
          </button>
        </EmptyState>
      ) : status === 'loading' && !showInventory ? (
        <EmptyState>Reading saved Patterns from the Controller…</EmptyState>
      ) : status === 'error' ? (
        <EmptyState>Saved Patterns could not be read. Check the connection, then refresh.</EmptyState>
      ) : presentedPrograms.owned.length === 0
        ? <EmptyState>No PXLBLZ Patterns are saved on this Controller.</EmptyState>
        : null}
      {(showInventory || showCachedPills) && <>{ownedGroup('pattern')}{ownedGroup('show')}</>}
      {showInventory && (
        <>
          <div className="mb-2 mt-5 flex flex-wrap items-center justify-between gap-3">
          <h2 className={selection.section === 'other' ? 'sr-only' : 'font-mono text-xs font-semibold uppercase tracking-wide text-zinc-300'}>
            Other Patterns <span className="text-zinc-500">({presentedPrograms.foreign.length})</span>
          </h2>
          {sectionControls('other', presentedPrograms.foreign.length)}
          </div>
          {presentedPrograms.foreign.length === 0 ? (
            <EmptyState>No other Patterns are saved on this Controller.</EmptyState>
          ) : (
            <table className={tableClass} aria-label="Other Patterns">
              <colgroup>
                {selection.section === 'other' && <col className="w-7" />}
                <col />
                <col className="w-24" />
              </colgroup>
              <thead>
                <tr>
                  {selection.section === 'other' && (
                    <th className={`${tableHeadClass} w-7`}>{allCheckbox('other')}</th>
                  )}
                  <SortableTableHead field="pattern" label="Pattern" sort={sort} onSort={updateSort} />
                  <th className={`${tableHeadClass} text-right`}><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {presentedPrograms.foreign.map((program) => {
                  const running = program.programId === activeProgramId
                  const deleteDisabledReason = !activeProgramKnown || program.programId === activatingProgramId
                    ? 'Waiting to confirm the running Pattern'
                    : running
                      ? 'Running now — switch to another Pattern first'
                      : null
                  return (
                    <tr
                      key={program.programId}
                      className={`group ${selection.selectedIds.includes(program.programId) ? 'bg-live/[0.05]' : running ? 'bg-emerald-500/[0.04]' : ''}`}
                    >
                      {selection.section === 'other' && selectionCheckbox(program, deleteDisabledReason)}
                      <SavedProgramNameCell
                        program={program}
                        running={running}
                        onOpen={onOpen}
                      />
                      <td className={`${tableCellClass} text-right`}>
                        <SavedProgramRowActions
                          program={program}
                          running={running}
                          disabled={actionsBusy}
                          activating={activatingProgramId === program.programId}
                          importing={importingProgramId === program.programId}
                          onRun={onRun}
                          onImport={onImport}
                          onDelete={onDelete}
                          deleteDisabledReason={deleteDisabledReason}
                          selecting={selection.section === 'other'}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  )
}

export function ControllerSavedProgramsPane({ profile }: { profile: ControllerProfile }) {
  const controllers = useControllerStore((state) => state.controllers)
  const setActiveController = useControllerStore((state) => state.setActive)
  const reconciliation = useControllerStore((state) => state.controllerReconciliations[profile.id])
  const reconcileControllerProfile = useControllerStore((state) => state.reconcileControllerProfile)
  const pauseReconciliation = useControllerStore((state) => state.pauseControllerReconciliation)
  const resumeReconciliation = useControllerStore((state) => state.resumeControllerReconciliation)
  const userPatterns = usePatternStore((state) => state.userPatterns)
  const showV2Rows = useShowStore((state) => state.showV2Rows)
  const addPattern = usePatternStore((state) => state.addPattern)
  const navigate = useRouterStore((state) => state.navigate)
  const profileController = controllerForProfile(profile, controllers)
  const liveIp = profileController?.phase === 'live' ? profileController.ip : undefined
  const liveEpoch = profileController?.phase === 'live' ? profileController.liveEpoch : undefined
  const controllerPrograms = useControllerPanelStore((state) => (
    liveIp ? state.programsByController[liveIp] ?? EMPTY_CONTROLLER_PROGRAMS : EMPTY_CONTROLLER_PROGRAMS
  ))
  const refreshControllerPrograms = useControllerPanelStore((state) => state.refreshPrograms)
  const panelActiveProgramId = useControllerPanelStore((state) => state.activeProgramId)
  const configSourceIp = useControllerPanelStore((state) => state.configSourceIp)
  const activatingProgramId = useControllerPanelStore((state) => state.activatingProgramId)
  const activateProgram = useControllerPanelStore((state) => state.activateProgram)
  const deleteProgram = useControllerPanelStore((state) => state.deleteProgram)
  const deletePrograms = useControllerPanelStore((state) => state.deletePrograms)
  const forgetDeletedSavedProgram = useControllerStore((state) => state.forgetDeletedSavedProgram)
  const pushRecordsRevision = useSyncExternalStore(
    subscribeControllerPushRecordsRevision,
    getControllerPushRecordsRevision,
    getControllerPushRecordsRevision,
  )
  const refreshGeneration = useControllerSavedProgramsLiveStore((state) => (
    state.refreshGenerationsByProfile[profile.id] ?? 0
  ))
  const savedProgramsRead = useControllerSavedProgramsLiveStore((state) => state.readsByProfile[profile.id])
  const syncSavedPrograms = useControllerSavedProgramsLiveStore((state) => state.syncProfile)
  const requestSavedProgramsRefresh = useControllerSavedProgramsLiveStore((state) => state.requestRefresh)
  const clearSavedPrograms = useControllerSavedProgramsLiveStore((state) => state.clearProfile)
  const [pendingImport, setPendingImport] = useState<PendingProgramImport | null>(null)
  const [importingProgramId, setImportingProgramId] = useState<string | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [runError, setRunError] = useState<{ programId: string; message: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<PendingProgramDelete | null>(null)
  const [deletingProgramId, setDeletingProgramId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteBaseline, setDeleteBaseline] = useState<ProgramListEntry[] | null>(null)
  const [selection, setSelection] = useState<ControllerPatternSelection>({ section: null, selectedIds: [] })
  const [pendingBatchDelete, setPendingBatchDelete] = useState<PendingProgramDelete[] | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDeleteProgress, setBatchDeleteProgress] = useState<BatchDeleteProgress | null>(null)
  const [batchDeleteOutcome, setBatchDeleteOutcome] = useState<BatchDeleteOutcome | null>(null)
  const batchLock = useRef(false)
  const provider = getControllerProvider()
  const [selectionSession, setSelectionSession] = useState({ liveIp, liveEpoch, profileId: profile.id, provider })
  if (selectionSession.liveIp !== liveIp || selectionSession.liveEpoch !== liveEpoch
    || selectionSession.profileId !== profile.id || selectionSession.provider !== provider) {
    setSelectionSession({ liveIp, liveEpoch, profileId: profile.id, provider })
    setSelection({ section: null, selectedIds: [] })
    if (!batchBusy) {
      setPendingBatchDelete(null)
      setBatchDeleteOutcome(null)
    }
  }
  const currentDeleteSession = useRef({
    controllerId: liveIp,
    liveEpoch,
    profileId: profile.id,
  })
  useEffect(() => {
    currentDeleteSession.current = {
      controllerId: liveIp,
      liveEpoch,
      profileId: profile.id,
    }
  }, [liveEpoch, liveIp, profile.id])
  const readKey = liveIp
    ? controllerSavedProgramsReadKey({
        controllerId: liveIp,
        liveEpoch,
        programs: controllerPrograms,
        pushRecordsRevision,
        refreshGeneration,
      })
    : ''
  const readIsCurrent = savedProgramsRead?.readKey === readKey
  const readStatus: SavedProgramsReadStatus = !liveIp
    ? 'offline'
    : !readIsCurrent || savedProgramsRead.phase === 'loading'
      ? 'loading'
      : savedProgramsRead.phase === 'failed'
        ? 'error'
        : 'ready'
  // Keep the final pass frame through its pending inventory handoff, only
  // for a pass seen on this live connection. Later rereads use row freshness.
  const liveSession = liveIp ? `${profile.id}:${liveIp}:${liveEpoch}` : undefined
  const [progressSession, setProgressSession] = useState<string>()
  const capturedPhase = reconciliation?.planCaptured ? reconciliation.phase : undefined
  const settlingPass = capturedPhase === 'current' && readStatus === 'loading'
    && progressSession === liveSession
  const nextProgressSession = capturedPhase === 'running' || settlingPass ? liveSession : undefined
  if (nextProgressSession !== progressSession) setProgressSession(nextProgressSession)
  const activeProgramId = configSourceIp === liveIp ? panelActiveProgramId : undefined
  // A Run failure and the running marker must never contradict each other
  // (#877): once the Controller reports the failed row running, the activation
  // was confirmed late and the alert is stale, so it clears for good — from the
  // store subscription, never by derivation, so a later switch cannot bring it
  // back.
  useEffect(() => {
    if (!runError) return
    const clearIfConfirmed = (state: { activeProgramId?: string; configSourceIp: string | null }) => {
      if (state.configSourceIp === liveIp && state.activeProgramId === runError.programId) setRunError(null)
    }
    clearIfConfirmed(useControllerPanelStore.getState())
    return useControllerPanelStore.subscribe(clearIfConfirmed)
  }, [liveIp, runError])
  const activeProgramKnown = liveIp !== undefined && configSourceIp === liveIp
  const pendingDeleteSessionIsCurrent = !pendingDelete || (
    pendingDelete.controllerId === liveIp
    && pendingDelete.liveEpoch === liveEpoch
    && pendingDelete.profileId === profile.id
    && pendingDelete.provider === getControllerProvider()
  )
  const deleteSessionKnown = activeProgramKnown && liveEpoch !== undefined
  const canReauthorizeDelete = !!pendingDelete
    && !pendingDeleteSessionIsCurrent
    && pendingDelete.controllerId === liveIp
    && pendingDelete.profileId === profile.id
    && deleteSessionKnown
  const deleteBlockedReason = !pendingDeleteSessionIsCurrent
    ? canReauthorizeDelete
      ? 'Controller reconnected — recheck it before retrying'
      : 'Controller session changed — close this dialog and choose the Pattern again'
    : !deleteSessionKnown
    ? 'Waiting to confirm the running Pattern'
    : pendingDelete?.program.programId === activeProgramId
      ? 'Running now — switch to another Pattern first'
      : null

  useEffect(() => {
    if (!liveIp) return
    if (useControllerStore.getState().activeIp !== liveIp) setActiveController(liveIp)
    useControllerPanelStore.getState().seed(liveIp)
  }, [liveIp, setActiveController])

  useEffect(() => {
    if (!liveIp) return
    void syncSavedPrograms(profile.id, {
      controllerId: liveIp,
      liveEpoch,
      programs: controllerPrograms,
      pushRecordsRevision,
      refreshGeneration,
      refreshPrograms: async () => {
        await refreshControllerPrograms(liveIp)
        return useControllerPanelStore.getState().programsByController[liveIp]
          ?? EMPTY_CONTROLLER_PROGRAMS
      },
    })
  }, [
    controllerPrograms,
    liveEpoch,
    liveIp,
    profile.id,
    pushRecordsRevision,
    refreshControllerPrograms,
    refreshGeneration,
    syncSavedPrograms,
  ])

  useEffect(() => () => clearSavedPrograms(profile.id), [clearSavedPrograms, profile.id])

  const readMatchesLiveConnection = savedProgramsRead?.controllerId === liveIp
    && savedProgramsRead?.liveEpoch === liveEpoch
  const inventoryRead = savedProgramsRead && readMatchesLiveConnection
    && (readStatus === 'ready' || savedProgramsRead.hasSnapshot)
    ? savedProgramsRead
    : null
  const hasInventorySnapshot = inventoryRead?.hasSnapshot === true
  // The last inventory can inform the offline progress line. Actions still
  // require inventory and a running-program read for the current live epoch.
  const progressRead = !liveIp && savedProgramsRead?.hasSnapshot ? savedProgramsRead : inventoryRead
  const installedMapStatus = profileController?.installedMap?.status
  const profileSignatureReady = readStatus === 'ready'
    && installedMapStatus !== 'loading'
    && installedMapStatus !== 'error'
  const offlineMapDim = profile.lastKnownInstalledMap?.status === 'absent'
    ? null
    : profile.lastKnownMapDim ?? null

  const programs = describeControllerSavedPrograms({
    controllerId: progressRead?.controllerId ?? '',
    programs: progressRead?.programs ?? EMPTY_CONTROLLER_PROGRAMS,
    bindings: progressRead?.bindings ?? {},
    pushRecords: progressRead?.pushRecords ?? {},
    profile,
    mapDim: liveIp ? profileController?.mapDim ?? null : offlineMapDim,
    profileSignatureReady: liveIp ? profileSignatureReady : progressRead !== null,
    studioPatterns: [
      ...userPatterns.map((pattern) => ({
        bindingKey: pattern.id,
        routeId: pattern.id,
        name: pattern.name,
        sourceHash: artifactHash(pattern.src),
      })),
      ...Object.keys(DEMOS).map((name) => ({
        bindingKey: `demo:${name}`,
        routeId: name,
        name,
        sourceHash: artifactHash(DEMOS[name]),
      })),
      ...STOCK_SHOW_CATALOGUE.flatMap((item) => {
        return [item.id, ...(item.legacySourceIds ?? [])].map((sourceId) => ({
          bindingKey: `show:${sourceId}`,
          routeId: `show:${item.id}`,
          name: item.name,
        }))
      }),
      // An exact personal Show id wins over a built-in's legacy source alias.
      ...showV2Rows.map((show) => ({
        bindingKey: `show:${show.id}`,
        routeId: `show:${show.id}`,
        name: show.name,
      })),
    ],
  })
  const savedPushRecords = progressRead?.pushRecords[progressRead.controllerId] ?? {}
  const groupEvidence: Record<SavedProgramGroup, WrapperTagEvidence[]> = { pattern: [], show: [] }
  for (const program of programs.owned) {
    groupEvidence[program.sourceKind].push({
      record: program.bindingKey ? savedPushRecords[program.bindingKey] : undefined,
      programId: program.programId,
      kind: program.sourceKind,
    })
  }
  // A reconnect replaces the inventory read before the new snapshot arrives.
  // Keep the last confirmed evidence for the pills only, never for row actions.
  const [lastWrapperInventory, setLastWrapperInventory] = useState<{
    profileId: string
    read: ControllerSavedProgramsRead
    groups: typeof groupEvidence
  }>()
  if (readStatus === 'ready' && inventoryRead && lastWrapperInventory?.read !== inventoryRead) {
    setLastWrapperInventory({ profileId: profile.id, read: inventoryRead, groups: groupEvidence })
  }
  const summaryEvidence = !progressRead && (readStatus === 'loading' || readStatus === 'offline')
    && lastWrapperInventory?.profileId === profile.id && (!liveIp || lastWrapperInventory.read.controllerId === liveIp)
    ? lastWrapperInventory.groups
    : groupEvidence
  const wrapperGroups: SavedWrapperGroups = {
    pattern: describeSavedWrapperGroup(summaryEvidence.pattern, profile),
    show: describeSavedWrapperGroup(summaryEvidence.show, profile),
  }
  // One freshness projection for the rows and inventory summary (#874): a
  // completed reconciliation snapshot never outranks the rows' fresh comparison.
  const savedPatternStatuses = resolveControllerSavedPatternStatuses(
    programs.owned,
    reconciliation?.programs ?? [],
  )
  const unavailableProgramIds = new Set(programs.owned
    .filter((program) => program.studioPatternMissing || program.showOutputContract?.kind === 'installation')
    .map((program) => program.programId))
  const managedStatuses = Object.fromEntries(Object.entries(savedPatternStatuses)
    .filter(([programId]) => !unavailableProgramIds.has(programId)))
  const sectionPrograms = selection.section === 'saved' ? programs.owned : programs.foreign
  const eligibleIds = deleteSessionKnown
    ? sectionPrograms.filter((program) => program.programId !== activeProgramId && program.programId !== activatingProgramId).map((program) => program.programId)
    : []
  const currentSelection = reconcileControllerPatternSelection(selection, eligibleIds)
  // Persist removals during the guarded render so a later status reversal cannot
  // resurrect a checked ID. React discards this render before publishing it.
  if (currentSelection.selectedIds.length !== selection.selectedIds.length) setSelection(currentSelection)

  async function runSavedProgram(program: ControllerSavedProgramRow) {
    if (!liveIp || liveEpoch === undefined) return
    setRunError(null)
    try {
      const expectedProvider = getControllerProvider()
      const expectedControllerId = liveIp
      const expectedProfileId = profile.id
      const expectedLiveEpoch = liveEpoch
      const sessionIsCurrent = () => {
        const current = currentDeleteSession.current
        const controller = useControllerStore.getState().controllers[expectedControllerId]
        return current.controllerId === expectedControllerId
          && current.liveEpoch === expectedLiveEpoch
          && current.profileId === expectedProfileId
          && controller?.phase === 'live'
          && controller.liveEpoch === expectedLiveEpoch
          && getControllerProvider() === expectedProvider
      }
      await queueControllerDeviceWrite(expectedControllerId, () => activateProgram(
        program.programId,
        {
          expectedControllerId,
          expectedProvider,
          sessionIsCurrent,
        },
      ))
    } catch (error) {
      setRunError({
        programId: program.programId,
        message: error instanceof Error ? error.message : 'Saved Pattern could not be run.',
      })
    }
  }

  async function readProgramImport(program: ControllerSavedProgramRow): Promise<PendingProgramImport> {
    const recovered = await getControllerProvider().readSavedProgram(program.programId)
    if (!recovered) throw new Error(`"${program.name}" is no longer on the Controller. Refresh the saved Pattern list.`)
    return {
      program,
      decision: decideSavedProgramImport({
        recovered,
        studioPatterns: [
          ...usePatternStore.getState().userPatterns.map((pattern) => ({ id: pattern.id, name: pattern.name })),
          ...Object.keys(DEMOS).map((name) => ({ id: `demo:${name}`, routeId: name, name })),
        ],
      }),
    }
  }

  async function applyProgramImport({ decision }: PendingProgramImport, open: boolean) {
    if (decision.kind === 'unavailable') throw new Error(decision.reason)
    if (decision.kind === 'open-existing') {
      if (open) navigate({ kind: 'studio', entity: { kind: 'patterns', id: decision.patternId } })
      return
    }
    const record = createSavedProgramPatternRecord(decision, newPersonalContentId(), Date.now())
    await addPattern(record)
    if (open) navigate({ kind: 'studio', entity: { kind: 'patterns', id: record.id } })
  }

  async function beginProgramImport(program: ControllerSavedProgramRow) {
    if (!liveIp || batchLock.current) return
    setImportError(null)
    setImportingProgramId(program.programId)
    try {
      setPendingImport(await readProgramImport(program))
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Saved Pattern could not be read.')
    } finally {
      setImportingProgramId(null)
    }
  }

  async function confirmProgramImport() {
    if (!pendingImport) return
    const { decision, program } = pendingImport
    if (decision.kind === 'unavailable') {
      setPendingImport(null)
      return
    }
    setImportingProgramId(program.programId)
    setImportError(null)
    try {
      await applyProgramImport(pendingImport, true)
      setPendingImport(null)
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Recovered Pattern could not be saved.')
    } finally {
      setImportingProgramId(null)
    }
  }

  async function executeProgramDelete(target: PendingProgramDelete, baseline: ProgramListEntry[] | null = null) {
    const { program } = target
    const sessionIsCurrent = () => {
      const current = currentDeleteSession.current
      const controller = useControllerStore.getState().controllers[target.controllerId]
      return current.controllerId === target.controllerId
        && current.liveEpoch === target.liveEpoch
        && current.profileId === target.profileId
        && controller?.phase === 'live'
        && controller.liveEpoch === target.liveEpoch
        && getControllerProvider() === target.provider
    }
    if (!sessionIsCurrent()) {
      throw new Error('Controller session changed — close this dialog and choose the Pattern again')
    }
    const panel = useControllerPanelStore.getState()
    if (panel.configSourceIp !== target.controllerId || panel.activatingProgramId === program.programId) {
      throw new Error('Waiting to confirm the running Pattern')
    }
    if (panel.activeProgramId === program.programId) {
      throw new Error('Running now — switch to another Pattern first')
    }

    let retainedBaseline = baseline
    try {
      await queueControllerDeviceWrite(target.controllerId, async () => {
        retainedBaseline = await deleteProgram(
          program.programId,
          {
            baseline: baseline ?? undefined,
            expectedControllerId: target.controllerId,
            expectedProgramName: target.expectedProgramName,
            expectedProvider: target.provider,
            sessionIsCurrent,
          },
        )
        const metadataResult = await removeManagedControllerSavedProgramMetadata({
          controllerId: target.controllerId,
          bindingKey: program.bindingKey,
          programId: program.programId,
        }, {
          getControllerBindings,
          setControllerBindings,
          getPushRecords,
          setPushRecords,
        })
        if (metadataResult.removed) {
          forgetDeletedSavedProgram(target.controllerId, metadataResult.bindingKey)
        }
      })
      return retainedBaseline
    } catch (error) {
      // Keep the original inventory even when metadata cleanup fails after deletion.
      if (error instanceof ControllerProgramDeletionError) throw error
      if (retainedBaseline) throw new ControllerProgramDeletionError(
        error instanceof Error ? error.message : 'Controller deletion failed.', retainedBaseline,
      )
      throw error
    }
  }

  async function confirmProgramDelete() {
    if (!pendingDelete) return
    const { program } = pendingDelete
    setDeletingProgramId(program.programId)
    setDeleteError(null)
    try {
      await executeProgramDelete(pendingDelete, deleteBaseline)
      requestSavedProgramsRefresh(pendingDelete.profileId)
      setDeleteBaseline(null)
      setPendingDelete(null)
    } catch (error) {
      const baseline = error instanceof ControllerProgramDeletionError ? error.baseline : deleteBaseline
      if (baseline) setDeleteBaseline([...baseline])
      const message = error instanceof Error ? error.message : 'Controller deletion failed.'
      setDeleteError(`Could not delete “${program.name}” from ${pendingDelete.controllerName}. ${message}`)
    } finally {
      setDeletingProgramId(null)
    }
  }

  function reauthorizeProgramDelete() {
    if (!pendingDelete || !liveIp || liveEpoch === undefined) return
    if (pendingDelete.controllerId !== liveIp || pendingDelete.profileId !== profile.id) return
    setPendingDelete({
      ...pendingDelete,
      controllerName: profile.name,
      liveEpoch,
      provider: getControllerProvider(),
    })
  }

  function snapshotDelete(program: ControllerSavedProgramRow): PendingProgramDelete | null {
    if (!liveIp || liveEpoch === undefined) return null
    const deviceProgram = inventoryRead?.programs.find((entry) => entry.id === program.programId)
    if (!deviceProgram) return null
    return {
      program, controllerId: liveIp, controllerName: profile.name,
      expectedProgramName: deviceProgram.name, liveEpoch, profileId: profile.id,
      provider: getControllerProvider(),
    }
  }

  function selectedPrograms() {
    // Reconcile again at the action boundary: stale blocked IDs cannot enter a confirmation.
    const selected = reconcileControllerPatternSelection(selection, eligibleIds)
    return selected.selectedIds.flatMap((id) => {
      const program = sectionPrograms.find((row) => row.programId === id)
      return program ? [program] : []
    })
  }

  async function performBatchDelete(targets: readonly PendingProgramDelete[]) {
    const [first] = targets
    const total = targets.length
    const nameOf = (id: string) => targets.find(({ program }) => program.programId === id)?.program.name ?? id
    const failures: string[] = []
    const sessionIsCurrent = () => {
      const current = currentDeleteSession.current
      const controller = useControllerStore.getState().controllers[first.controllerId]
      return current.controllerId === first.controllerId
        && current.liveEpoch === first.liveEpoch
        && current.profileId === first.profileId
        && controller?.phase === 'live'
        && controller.liveEpoch === first.liveEpoch
        && getControllerProvider() === first.provider
    }
    // Panel telemetry refuses a target before any device traffic; the store then
    // rechecks the running Pattern against the Controller's own config.
    const panel = useControllerPanelStore.getState()
    const eligible = targets.filter(({ program }) => {
      const reason = !sessionIsCurrent()
        ? 'Controller session changed — close this dialog and choose the Pattern again'
        : panel.configSourceIp !== first.controllerId || panel.activatingProgramId === program.programId
          ? 'Waiting to confirm the running Pattern'
          : panel.activeProgramId === program.programId
            ? 'Running now — switch to another Pattern first'
            : null
      if (reason) failures.push(`${program.name}: ${reason}`)
      return reason === null
    })
    const offset = total - eligible.length
    setBatchDeleteProgress({ processed: offset, total, confirming: false })
    let deleted = 0
    let published = eligible.length === 0
    let storeSessionCurrent = true
    if (eligible.length > 0) {
      const result = await queueControllerDeviceWrite(first.controllerId, () => deletePrograms(
        eligible.map(({ program, expectedProgramName }) => ({ id: program.programId, expectedName: expectedProgramName })),
        {
          expectedControllerId: first.controllerId,
          expectedProvider: first.provider,
          sessionIsCurrent,
          onProgress: (processed, count) => setBatchDeleteProgress({
            processed: offset + processed, total, confirming: processed === count,
          }),
          // The final read confirmed these deletions on the Controller, so their
          // metadata is cleared even if the session changes meanwhile, as a
          // single delete does after its own confirmation (#870).
          onConfirmed: async (confirmedIds) => {
            for (const id of confirmedIds) {
              const target = eligible.find(({ program }) => program.programId === id)!
              try {
                const metadataResult = await removeManagedControllerSavedProgramMetadata({
                  controllerId: target.controllerId,
                  bindingKey: target.program.bindingKey,
                  programId: id,
                }, { getControllerBindings, setControllerBindings, getPushRecords, setPushRecords })
                if (metadataResult.removed) forgetDeletedSavedProgram(target.controllerId, metadataResult.bindingKey)
              } catch (error) {
                failures.push(`${target.program.name}: deleted from the Controller, but PXLBLZ could not clear its metadata. ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          },
        },
      ))
      deleted = result.confirmedIds.length
      published = result.published
      storeSessionCurrent = result.sessionCurrent
      failures.push(...result.failed.map(({ id, reason }) => `${nameOf(id)}: ${reason}`))
      failures.push(...result.collateral.map((program) => `${program.name}: not deleted by this batch, but the Controller no longer lists it under this name.`))
    }
    // The store's verdict also covers a stopped panel session, which this pane cannot see.
    return { outcome: { deleted, total, failures }, published, sessionCurrent: storeSessionCurrent && sessionIsCurrent() }
  }

  async function performBatch(operation: 'delete' | 'import') {
    if (batchLock.current) return
    const targets = operation === 'delete' ? pendingBatchDelete : selectedPrograms().flatMap((program) => {
      const target = snapshotDelete(program)
      return target ? [target] : []
    })
    if (!targets?.length) return
    batchLock.current = true
    setBatchBusy(true)
    setImportError(null)
    setDeleteError(null)
    let refresh = true
    try {
      if (operation === 'delete') {
        try {
          const { outcome, published, sessionCurrent } = await performBatchDelete(targets)
          setBatchDeleteOutcome(outcome)
          // An abandoned session's batch must not start a read on its successor.
          refresh = !published && sessionCurrent
        } catch (error) {
          setBatchDeleteOutcome({
            deleted: 0, total: targets.length,
            failures: [error instanceof Error ? error.message : 'Controller deletion failed.'],
          })
        }
        return
      }
      const result = await runControllerPatternBatch(targets.map(({ program }) => ({ id: program.programId, name: program.name })), async ({ id }) => {
        const target = targets.find(({ program }) => program.programId === id)!
        setImportingProgramId(id)
        const sessionIsCurrent = () => {
          const current = currentDeleteSession.current
          const panel = useControllerPanelStore.getState()
          return current.profileId === target.profileId && current.controllerId === target.controllerId
            && current.liveEpoch === target.liveEpoch && getControllerProvider() === target.provider
            && panel.configSourceIp === target.controllerId && panel.activeProgramId !== id
            && panel.activatingProgramId !== id
        }
        if (!sessionIsCurrent()) throw new Error('Controller session or running Pattern changed')
        const pending = await readProgramImport(target.program)
        if (!sessionIsCurrent()) throw new Error('Controller session or running Pattern changed')
        await applyProgramImport(pending, false)
      })
      if (result.failed.length) setImportError(result.failed.map(({ pattern, error }) => `${pattern.name}: ${error}`).join('\n'))
    } finally {
      // A published final read already carries the inventory; refresh only when it did not.
      if (refresh) requestSavedProgramsRefresh(targets[0].profileId)
      setSelection({ section: null, selectedIds: [] })
      setImportingProgramId(null)
      setBatchDeleteProgress(null)
      setBatchBusy(false)
      batchLock.current = false
    }
  }

  function closeBatchDelete() {
    if (batchLock.current) return
    setPendingBatchDelete(null)
    setBatchDeleteOutcome(null)
  }

  return (
    <div data-testid="controller-saved-programs-pane" className="h-full min-h-0 overflow-x-hidden overflow-y-auto bg-zinc-950 text-zinc-200">
      {pendingBatchDelete && <BatchDeleteDialog
        targets={pendingBatchDelete}
        busy={batchBusy}
        progress={batchDeleteProgress}
        outcome={batchDeleteOutcome}
        onCancel={closeBatchDelete}
        onConfirm={() => void performBatch('delete')}
      />}
      <ImportProgramDialog
        pending={pendingImport}
        busy={importingProgramId !== null}
        onCancel={() => setPendingImport(null)}
        onConfirm={() => void confirmProgramImport()}
      />
      <DeleteProgramDialog
        pending={pendingDelete}
        controllerName={pendingDelete?.controllerName ?? profile.name}
        busy={deletingProgramId !== null}
        blockedReason={deleteBlockedReason}
        error={deleteError}
        canReauthorize={canReauthorizeDelete}
        onCancel={() => {
          setPendingDelete(null)
          setDeleteError(null)
          setDeleteBaseline(null)
        }}
        onConfirm={() => void confirmProgramDelete()}
        onReauthorize={reauthorizeProgramDelete}
      />
      <SavedProgramsInventory
        status={readStatus}
        programs={programs}
        profile={profile}
        managedProgress={(
          <ManagedPatternReconciliation
            profile={profile}
            connected={liveIp !== undefined}
            reconciliation={reconciliation}
            settlingPass={settlingPass}
            statuses={managedStatuses}
            onPause={() => pauseReconciliation(profile.id)}
            onResume={() => resumeReconciliation(profile.id)}
            onRetry={() => {
              void reconcileControllerProfile(profile.id).catch((error: unknown) => {
                console.error('Managed Pattern reconciliation failed', error)
              })
            }}
          />
        )}
        wrapperGroups={wrapperGroups}
        statuses={savedPatternStatuses}
        hasSnapshot={hasInventorySnapshot}
        activeProgramId={activeProgramId}
        activeProgramKnown={deleteSessionKnown}
        activatingProgramId={activatingProgramId}
        selection={currentSelection}
        eligibleIds={eligibleIds}
        batchBusy={batchBusy}
        onEnterSelection={(section) => setSelection(enterControllerPatternSelection(section))}
        onDone={() => setSelection({ section: null, selectedIds: [] })}
        onToggle={(id) => setSelection((current) => toggleControllerPatternSelection(current, id, eligibleIds))}
        onToggleAll={() => setSelection((current) => toggleAllControllerPatternSelection(current, eligibleIds))}
        onBatchImport={() => void performBatch('import')}
        onBatchDelete={() => {
          const targets = selectedPrograms().flatMap((program) => {
            const target = snapshotDelete(program)
            return target ? [target] : []
          })
          if (targets.length) setPendingBatchDelete(targets)
        }}
        onOpen={(routeId) => navigate({
          kind: 'studio',
          entity: routeId.startsWith('show:')
            ? { kind: 'shows', id: routeId.slice('show:'.length) }
            : { kind: 'patterns', id: routeId },
        })}
        onRun={(program) => void runSavedProgram(program)}
        onImport={(program) => void beginProgramImport(program)}
        onDelete={(program) => {
          const target = snapshotDelete(program)
          if (!target) return
          setDeleteError(null)
          setDeleteBaseline(null)
          setPendingDelete(target)
        }}
        importingProgramId={importingProgramId}
        deletingProgramId={deletingProgramId}
        error={runError?.message ?? importError}
      />
    </div>
  )
}
