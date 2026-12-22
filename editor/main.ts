// Polyglot Notebook interactive Custom Editor UI (Bun + Pure-TS Jupyter ZMTP).
// Syncs `.ipynb`/`.bun.ipynb` via `orca.document.session()`, matches Orca's active theme
// `tokenColors` (Dracula, Catppuccin, GitHub, etc.), and streams outputs with authoritative
// run reconciliation so cells never stall.

import type { EditorSession } from 'orca/frame'
import '../shared/protocol.ts'
import {
  appendStreamOutput,
  generateCellId,
  inferNotebookLanguage,
  type CellType,
  type NotebookCell,
  type NotebookDocument
} from '../shared/nbformat.ts'
import type {
  RuntimeDescriptor,
  SessionSnapshot,
  SessionStreamEvent,
  SyntaxThemePalette,
  WorkspaceOption
} from '../shared/protocol.ts'
import { highlightCode } from './highlight.ts'
import { renderMarkdown } from './markdown.ts'
import { renderOutputs } from './outputs.ts'
import { startNotebookSync } from './sync.ts'

const tabSessionId = `nb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const RECONCILE_POLL_MS = 1_500

type RunStatus = 'ok' | 'error' | 'interrupted' | 'timeout'

type ActiveRunTracker = {
  runId: string
  cellId: string
  resolve: (status: RunStatus) => void
  pollTimer: ReturnType<typeof setInterval> | null
}

type UiState = {
  doc: NotebookDocument
  readOnly: boolean
  runtimes: RuntimeDescriptor[]
  selectedRuntimeId: string
  session: SessionSnapshot | null
  workspaces: WorkspaceOption[]
  cwd: string
  activeCellId: string | null
  editingMarkdownIds: Set<string>
  runningCellIds: Set<string>
  runningAll: boolean
  cellDurations: Map<string, number>
  wordWrap: boolean
  bannerError: string | null
  bannerInfo: string | null
}

let docSession: EditorSession<NotebookDocument> | null = null
let state: UiState | null = null

const activeRunsByRunId = new Map<string, ActiveRunTracker>()
const cellActiveRunId = new Map<string, string>()
const finishedRunStatus = new Map<string, RunStatus>()

function applySyntaxPalette(palette: SyntaxThemePalette): void {
  const root = document.documentElement
  root.style.setProperty('--syn-comment', palette.comment)
  root.style.setProperty('--syn-comment-style', palette.commentItalic ? 'italic' : 'normal')
  root.style.setProperty('--syn-keyword', palette.keyword)
  root.style.setProperty('--syn-operator', palette.operator)
  root.style.setProperty('--syn-string', palette.string)
  root.style.setProperty('--syn-escape', palette.escape)
  root.style.setProperty('--syn-number', palette.number)
  root.style.setProperty('--syn-constant', palette.constant)
  root.style.setProperty('--syn-function', palette.function)
  root.style.setProperty('--syn-type', palette.type)
  root.style.setProperty('--syn-property', palette.property)
  root.style.setProperty('--syn-decorator', palette.decorator)
  root.style.setProperty('--syn-punctuation', palette.punctuation)
  root.style.setProperty('--syn-variable', palette.variable)
  root.style.setProperty('--syn-invalid', palette.invalid)
}

/** Reads Orca's live injected `--orca-*` tokens and asks the worker for the matching theme's tokenColors. */
async function syncActiveSyntaxTheme(forcedScheme?: 'dark' | 'light'): Promise<void> {
  const root = document.documentElement
  const computed = getComputedStyle(root)
  const colorScheme: 'dark' | 'light' =
    forcedScheme ?? (root.classList.contains('light') ? 'light' : 'dark')

  const readVar = (name: string): string | undefined => {
    const val = computed.getPropertyValue(name).trim()
    return val.length > 0 ? val : undefined
  }

  try {
    const palette = await orca.plugin.request('notebook.resolveTheme', {
      colorScheme,
      ...(readVar('--orca-background') ? { background: readVar('--orca-background') } : {}),
      ...(readVar('--orca-primary') ? { primary: readVar('--orca-primary') } : {}),
      ...(readVar('--orca-card') ? { card: readVar('--orca-card') } : {}),
      ...(readVar('--orca-foreground') ? { foreground: readVar('--orca-foreground') } : {})
    })
    applySyntaxPalette(palette)
  } catch {
    // Keep CSS fallback tokens if worker is transiently unavailable.
  }
}

function applySessionSnapshot(snapshot: SessionSnapshot | null): void {
  if (!state || !snapshot) return
  if (state.session && snapshot.stateSeq < state.session.stateSeq) {
    return
  }
  state.session = snapshot
  if (snapshot.lastError) {
    state.bannerError = snapshot.lastError
  }
}

function applyTypography(typo: {
  cssFontFamily: string
  fontSize: number
  lineHeight: number
  wordWrap: 'on' | 'off'
}): void {
  const root = document.documentElement
  root.style.setProperty('--nb-editor-font', typo.cssFontFamily)
  root.style.setProperty('--nb-editor-size', `${typo.fontSize}px`)
  root.style.setProperty('--nb-editor-line-height', String(typo.lineHeight / typo.fontSize || 1.5))
  if (state) {
    state.wordWrap = typo.wordWrap === 'on'
  }
}

function autoSizeMarkdownTextarea(el: HTMLTextAreaElement): void {
  el.style.height = 'auto'
  el.style.height = `${Math.max(64, el.scrollHeight + 2)}px`
}

function renderCodeBackdrop(codeEl: HTMLElement, source: string, language: string): void {
  // Trailing newline guarantees empty final lines match textarea height 1:1.
  const suffix = source.endsWith('\n') || source.length === 0 ? '\n' : ''
  codeEl.innerHTML = highlightCode(source, language) + suffix
}

function commitDoc(nextDoc: NotebookDocument): void {
  if (!state || !docSession) return
  state.doc = nextDoc
  if (!state.readOnly) {
    docSession.change(nextDoc)
  }
}

function updateCell(cellId: string, updater: (cell: NotebookCell) => NotebookCell): void {
  if (!state) return
  const cells = state.doc.cells.map((c) => (c.id === cellId ? updater(c) : c))
  commitDoc({ ...state.doc, cells })
}

function setActiveCellVisual(cellId: string | null): void {
  if (!state) return
  state.activeCellId = cellId
  document.querySelectorAll<HTMLElement>('.nb-cell.is-active').forEach((el) => {
    if (el.dataset.cellId !== cellId) {
      el.classList.remove('is-active')
    }
  })
  if (cellId) {
    const card = document.querySelector<HTMLElement>(`.nb-cell[data-cell-id="${CSS.escape(cellId)}"]`)
    card?.classList.add('is-active')
  }
}

function focusCell(cellId: string, options?: { scroll?: boolean }): void {
  setActiveCellVisual(cellId)
  requestAnimationFrame(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>(
      `textarea[data-cell-id="${CSS.escape(cellId)}"]`
    )
    const card = document.querySelector<HTMLElement>(
      `.nb-cell[data-cell-id="${CSS.escape(cellId)}"]`
    )
    if (textarea) {
      textarea.focus({ preventScroll: true })
      if (textarea.classList.contains('nb-md-input')) {
        autoSizeMarkdownTextarea(textarea)
      }
      if (options?.scroll !== false) {
        card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
      return
    }
    if (card) {
      card.focus({ preventScroll: true })
      if (options?.scroll !== false) {
        card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    }
  })
}

function advanceAfterCell(cellId: string): void {
  if (!state) return
  const idx = state.doc.cells.findIndex((c) => c.id === cellId)
  if (idx === -1) return
  const nextCell = state.doc.cells[idx + 1]
  if (nextCell) {
    focusCell(nextCell.id, { scroll: true })
  } else if (!state.readOnly) {
    insertCell(idx + 1, 'code')
  }
}

function insertCell(atIndex: number, type: CellType): NotebookCell {
  const cell: NotebookCell = {
    id: generateCellId(),
    cell_type: type,
    source: '',
    metadata: {},
    execution_count: null,
    outputs: []
  }
  if (!state) return cell
  const cells = [...state.doc.cells]
  cells.splice(Math.max(0, Math.min(cells.length, atIndex)), 0, cell)
  state.activeCellId = cell.id
  if (type === 'markdown') {
    state.editingMarkdownIds.add(cell.id)
  }
  commitDoc({ ...state.doc, cells })
  render()
  focusCell(cell.id, { scroll: true })
  return cell
}

function deleteCell(cellId: string): void {
  if (!state || state.readOnly) return
  const idx = state.doc.cells.findIndex((c) => c.id === cellId)
  if (idx === -1) return
  const cells = state.doc.cells.filter((c) => c.id !== cellId)
  state.editingMarkdownIds.delete(cellId)
  state.runningCellIds.delete(cellId)
  const runId = cellActiveRunId.get(cellId)
  if (runId) {
    settleRunTracker(runId, 'interrupted')
  }
  if (state.activeCellId === cellId) {
    state.activeCellId = cells[Math.min(idx, cells.length - 1)]?.id ?? null
  }
  commitDoc({ ...state.doc, cells })
  render()
}

function moveCell(cellId: string, delta: -1 | 1): void {
  if (!state || state.readOnly) return
  const idx = state.doc.cells.findIndex((c) => c.id === cellId)
  const target = idx + delta
  if (idx === -1 || target < 0 || target >= state.doc.cells.length) return
  const cells = [...state.doc.cells]
  const [item] = cells.splice(idx, 1)
  cells.splice(target, 0, item)
  commitDoc({ ...state.doc, cells })
  render()
}

function toggleCellType(cellId: string): void {
  if (!state || state.readOnly) return
  updateCell(cellId, (cell) => {
    const nextType: CellType = cell.cell_type === 'code' ? 'markdown' : 'code'
    if (nextType === 'markdown') {
      state?.editingMarkdownIds.add(cellId)
    } else {
      state?.editingMarkdownIds.delete(cellId)
    }
    return {
      ...cell,
      cell_type: nextType,
      execution_count: nextType === 'code' ? cell.execution_count : null,
      outputs: nextType === 'code' ? cell.outputs : []
    }
  })
  render()
  focusCell(cellId, { scroll: false })
}

function clearCellOutput(cellId: string): void {
  if (!state || state.readOnly) return
  state.cellDurations.delete(cellId)
  updateCell(cellId, (cell) => ({ ...cell, outputs: [], execution_count: null }))
  renderOutputsOnly(cellId)
  syncCellChrome(cellId)
}

function clearAllOutputs(): void {
  if (!state || state.readOnly) return
  state.cellDurations.clear()
  const cells = state.doc.cells.map((c) =>
    c.cell_type === 'code' ? { ...c, outputs: [], execution_count: null } : c
  )
  commitDoc({ ...state.doc, cells })
  render()
}

function languageExtension(lang: string): { ext: string; mime: string } {
  const lower = lang.toLowerCase()
  if (lower === 'rust') return { ext: '.rs', mime: 'text/rust' }
  if (lower === 'r') return { ext: '.r', mime: 'text/x-r-source' }
  if (lower === 'javascript') return { ext: '.js', mime: 'text/javascript' }
  if (lower === 'python') return { ext: '.py', mime: 'text/x-python' }
  return { ext: '.ts', mime: 'text/typescript' }
}

function updateNotebookKernelMetadata(runtime: RuntimeDescriptor): void {
  if (!state || state.readOnly) return
  const { ext, mime } = languageExtension(runtime.language)
  const nextMeta = {
    ...state.doc.metadata,
    kernelspec: {
      ...(state.doc.metadata.kernelspec ?? {}),
      name: runtime.kernelName,
      display_name: runtime.displayName,
      language: runtime.language
    },
    language_info: {
      ...(state.doc.metadata.language_info ?? {}),
      name: runtime.language,
      file_extension: ext,
      mimetype: mime
    }
  }
  commitDoc({ ...state.doc, metadata: nextMeta })
}

function settleRunTracker(runId: string, status: RunStatus): void {
  finishedRunStatus.set(runId, status)
  if (finishedRunStatus.size > 128) {
    const oldest = finishedRunStatus.keys().next().value
    if (oldest !== undefined) finishedRunStatus.delete(oldest)
  }
  const tracker = activeRunsByRunId.get(runId)
  if (!tracker) return
  activeRunsByRunId.delete(runId)
  if (tracker.pollTimer) {
    clearInterval(tracker.pollTimer)
  }
  if (cellActiveRunId.get(tracker.cellId) === runId) {
    cellActiveRunId.delete(tracker.cellId)
  }
  state?.runningCellIds.delete(tracker.cellId)
  tracker.resolve(status)
}

function clearAllRunTrackers(status: RunStatus): void {
  for (const runId of [...activeRunsByRunId.keys()]) {
    settleRunTracker(runId, status)
  }
  cellActiveRunId.clear()
  state?.runningCellIds.clear()
}

async function reconcileRun(runId: string, cellId: string): Promise<void> {
  if (!state || !activeRunsByRunId.has(runId)) return
  try {
    const res = await orca.plugin.request('notebook.getRunState', {
      sessionId: tabSessionId,
      runId
    })
    if (!state || !activeRunsByRunId.has(runId)) return
    if (res.session) {
      applySessionSnapshot(res.session)
    }
    if (!res.run) {
      settleRunTracker(runId, 'interrupted')
      syncCellChrome(cellId)
      syncToolbarUi()
      return
    }
    if (res.run.done) {
      if (res.run.outputs.length > 0 || res.run.cleared) {
        updateCell(cellId, (c) => ({
          ...c,
          outputs: res.run!.outputs,
          execution_count: res.run!.executionCount ?? c.execution_count
        }))
        renderOutputsOnly(cellId)
      } else if (res.run.executionCount !== undefined) {
        updateCell(cellId, (c) => ({ ...c, execution_count: res.run!.executionCount! }))
      }
      if (res.run.durationMs !== undefined) {
        state.cellDurations.set(cellId, res.run.durationMs)
      }
      settleRunTracker(runId, res.run.status ?? 'ok')
      syncCellChrome(cellId)
      syncToolbarUi()
    }
  } catch {
    // Worker transiently busy; retry on next poll tick.
  }
}

async function runCell(cellId: string): Promise<RunStatus> {
  if (!state) return 'error'
  const cell = state.doc.cells.find((c) => c.id === cellId)
  if (!cell) return 'error'

  if (cell.cell_type === 'markdown') {
    if (state.editingMarkdownIds.has(cellId)) {
      state.editingMarkdownIds.delete(cellId)
      render()
    }
    return 'ok'
  }

  if (state.runningCellIds.has(cellId)) {
    const existingRunId = cellActiveRunId.get(cellId)
    if (existingRunId && activeRunsByRunId.has(existingRunId)) {
      return new Promise<RunStatus>((resolve) => {
        const prev = activeRunsByRunId.get(existingRunId)!
        const prevResolve = prev.resolve
        prev.resolve = (status) => {
          prevResolve(status)
          resolve(status)
        }
      })
    }
    state.runningCellIds.delete(cellId)
  }

  const runtime = state.runtimes.find((r) => r.id === state!.selectedRuntimeId)
  if (!runtime || !runtime.available) {
    state.bannerError =
      runtime?.detail ?? 'Selected runtime is not available. Choose an installed kernel.'
    syncToolbarUi()
    return 'error'
  }

  state.bannerError = null
  state.runningCellIds.add(cellId)
  state.cellDurations.delete(cellId)
  updateCell(cellId, (c) => ({ ...c, outputs: [] }))
  renderOutputsOnly(cellId)
  syncCellChrome(cellId)
  syncToolbarUi()

  try {
    const ack = await orca.plugin.request(
      'notebook.execute',
      {
        sessionId: tabSessionId,
        cellId,
        code: cell.source,
        runtimeId: state.selectedRuntimeId,
        ...(state.cwd ? { cwd: state.cwd } : {})
      },
      { timeoutMs: 60_000 }
    )

    applySessionSnapshot(ack.session)

    const alreadyFinished = finishedRunStatus.get(ack.runId)
    if (alreadyFinished !== undefined) {
      state.runningCellIds.delete(cellId)
      syncCellChrome(cellId)
      syncToolbarUi()
      return alreadyFinished
    }

    cellActiveRunId.set(cellId, ack.runId)
    syncToolbarUi()

    return await new Promise<RunStatus>((resolve) => {
      const pollTimer = setInterval(() => {
        void reconcileRun(ack.runId, cellId)
      }, RECONCILE_POLL_MS)

      activeRunsByRunId.set(ack.runId, {
        runId: ack.runId,
        cellId,
        resolve,
        pollTimer
      })
    })
  } catch (error) {
    state.runningCellIds.delete(cellId)
    const msg = error instanceof Error ? error.message : String(error)
    state.bannerError = msg
    updateCell(cellId, (c) => ({
      ...c,
      outputs: [
        {
          output_type: 'error',
          ename: 'KernelLaunchError',
          evalue: msg,
          traceback: [msg]
        }
      ]
    }))
    renderOutputsOnly(cellId)
    syncCellChrome(cellId)
    syncToolbarUi()
    return 'error'
  }
}

async function runAllCells(): Promise<void> {
  if (!state || state.runningAll) return
  state.runningAll = true
  state.bannerError = null
  syncToolbarUi()

  try {
    const codeCellIds = state.doc.cells
      .filter((c) => c.cell_type === 'code')
      .map((c) => c.id)

    for (const cellId of codeCellIds) {
      if (!state || !state.runningAll) break
      if (!state.doc.cells.some((c) => c.id === cellId)) continue
      const status = await runCell(cellId)
      if (status !== 'ok') {
        setActiveCellVisual(cellId)
        document
          .querySelector<HTMLElement>(`.nb-cell[data-cell-id="${CSS.escape(cellId)}"]`)
          ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        break
      }
    }
  } finally {
    if (state) {
      state.runningAll = false
      syncToolbarUi()
    }
  }
}

async function interruptKernel(): Promise<void> {
  if (!state) return
  state.runningAll = false
  try {
    const res = await orca.plugin.request('notebook.interrupt', { sessionId: tabSessionId })
    if (res.session) {
      applySessionSnapshot(res.session)
    }
    const liveRuns = new Set(res.activeRunIds ?? [])
    for (const [runId, tracker] of [...activeRunsByRunId.entries()]) {
      if (!liveRuns.has(runId)) {
        settleRunTracker(runId, 'interrupted')
        syncCellChrome(tracker.cellId)
      }
    }
    if (liveRuns.size === 0) {
      for (const cellId of [...state.runningCellIds]) {
        state.runningCellIds.delete(cellId)
        syncCellChrome(cellId)
      }
    }
    syncToolbarUi()
  } catch (error) {
    clearAllRunTrackers('interrupted')
    state.bannerError = error instanceof Error ? error.message : String(error)
    render()
  }
}

async function restartKernel(): Promise<void> {
  if (!state) return
  state.runningAll = false
  state.bannerError = null
  clearAllRunTrackers('interrupted')
  if (state.session) {
    state.session = { ...state.session, state: 'starting' }
  }
  syncToolbarUi()
  for (const c of state.doc.cells) {
    if (c.cell_type === 'code') syncCellChrome(c.id)
  }
  try {
    const nextSession = await orca.plugin.request('notebook.restart', {
      sessionId: tabSessionId,
      runtimeId: state.selectedRuntimeId,
      ...(state.cwd ? { cwd: state.cwd } : {})
    })
    applySessionSnapshot(nextSession)
  } catch (error) {
    state.bannerError = error instanceof Error ? error.message : String(error)
  }
  syncToolbarUi()
}

async function applyCwd(nextCwd: string): Promise<void> {
  if (!state) return
  const trimmed = nextCwd.trim()
  if (!trimmed) return
  try {
    const res = await orca.plugin.request('notebook.setCwd', {
      sessionId: tabSessionId,
      cwd: trimmed
    })
    state.cwd = res.cwd
    if (res.session) {
      applySessionSnapshot(res.session)
    }
    state.bannerError = null
  } catch (error) {
    state.bannerError = error instanceof Error ? error.message : String(error)
  }
  syncToolbarUi()
}

function handleWorkerEvent(event: SessionStreamEvent): void {
  if (!state || event.sessionId !== tabSessionId) {
    return
  }
  if (event.kind === 'state') {
    applySessionSnapshot(event.session)
    syncToolbarUi()
    return
  }
  if (event.kind === 'clear_output') {
    const cellId = event.cellId || activeRunsByRunId.get(event.runId)?.cellId
    if (cellId) {
      updateCell(cellId, (c) => ({ ...c, outputs: [] }))
      renderOutputsOnly(cellId)
    }
    return
  }
  if (event.kind === 'output') {
    const cellId = event.cellId || activeRunsByRunId.get(event.runId)?.cellId
    if (!cellId) return
    updateCell(cellId, (c) => {
      if (event.output.output_type === 'stream') {
        const text = event.output.text.join('')
        return { ...c, outputs: appendStreamOutput(c.outputs, event.output.name, text) }
      }
      return { ...c, outputs: [...c.outputs, event.output] }
    })
    renderOutputsOnly(cellId)
    return
  }
  if (event.kind === 'done') {
    const cellId = event.cellId || activeRunsByRunId.get(event.runId)?.cellId
    if (cellId) {
      state.runningCellIds.delete(cellId)
      state.cellDurations.set(cellId, event.durationMs)
      updateCell(cellId, (c) => ({ ...c, execution_count: event.executionCount }))
    }
    settleRunTracker(event.runId, event.status)
    if (cellId) {
      syncCellChrome(cellId)
    }
    syncToolbarUi()
  }
}

function renderOutputsOnly(cellId: string): void {
  if (!state) return
  const cell = state.doc.cells.find((c) => c.id === cellId)
  const cellMain = document.querySelector<HTMLElement>(
    `.nb-cell[data-cell-id="${CSS.escape(cellId)}"] .nb-cell-main`
  )
  if (!cell || !cellMain) {
    return
  }
  const existing = cellMain.querySelector('.nb-outputs')
  if (cell.outputs.length === 0) {
    existing?.remove()
    return
  }
  const nextOutputs = renderOutputs(cell.outputs)
  if (existing) {
    existing.replaceWith(nextOutputs)
  } else {
    cellMain.appendChild(nextOutputs)
  }
}

function syncCellChrome(cellId: string): void {
  if (!state) return
  const cell = state.doc.cells.find((c) => c.id === cellId)
  const cellEl = document.querySelector<HTMLElement>(`.nb-cell[data-cell-id="${CSS.escape(cellId)}"]`)
  if (!cell || !cellEl) return

  const isRunning = state.runningCellIds.has(cellId)
  cellEl.classList.toggle('is-running', isRunning)

  const runBtn = cellEl.querySelector<HTMLButtonElement>('.nb-run-btn')
  if (runBtn) {
    runBtn.classList.toggle('is-running', isRunning)
    runBtn.title = isRunning ? 'Interrupt running cell' : 'Run cell (Shift+Enter)'
    runBtn.textContent = isRunning ? '■' : '▷'
  }

  const countEl = cellEl.querySelector<HTMLElement>('.nb-exec-count')
  if (countEl) {
    countEl.textContent = isRunning
      ? '[*]'
      : cell.execution_count !== null
        ? `[${cell.execution_count}]`
        : '[ ]'
  }

  const durEl = cellEl.querySelector<HTMLElement>('.nb-duration')
  const duration = state.cellDurations.get(cellId)
  if (durEl) {
    durEl.textContent =
      duration === undefined
        ? ''
        : duration < 1000
          ? `${duration} ms`
          : `${(duration / 1000).toFixed(2)} s`
  }

  const clearBtn = cellEl.querySelector<HTMLButtonElement>('[data-action="clear-output"]')
  if (clearBtn) {
    clearBtn.style.display = cell.outputs.length > 0 ? '' : 'none'
  }
}

function syncToolbarUi(): void {
  if (!state) return
  const s = state
  const rawKernelState = s.session?.state ?? 'disconnected'
  const effectiveState =
    s.runningCellIds.size > 0
      ? 'busy'
      : rawKernelState === 'busy' && activeRunsByRunId.size === 0
        ? 'idle'
        : rawKernelState

  const dot = document.querySelector<HTMLElement>('[data-ui="kernel-dot"]')
  if (dot) {
    dot.className = `nb-dot nb-dot-${effectiveState}`
  }

  const label = document.querySelector<HTMLElement>('[data-ui="kernel-label"]')
  if (label) {
    label.textContent =
      effectiveState === 'idle'
        ? 'Ready'
        : effectiveState === 'busy'
          ? 'Running…'
          : effectiveState === 'starting'
            ? 'Starting…'
            : effectiveState === 'error'
              ? 'Error'
              : 'Idle (lazy start)'
  }

  const hasBusy = s.runningCellIds.size > 0 || s.runningAll || effectiveState === 'busy'

  const runAllBtn = document.querySelector<HTMLButtonElement>('[data-ui="run-all-btn"]')
  if (runAllBtn) {
    runAllBtn.disabled = s.runningAll || s.doc.cells.every((c) => c.cell_type !== 'code')
    runAllBtn.textContent = s.runningAll ? '⏳ Running All…' : '▶ Run All'
  }

  const interruptBtn = document.querySelector<HTMLButtonElement>('[data-ui="interrupt-btn"]')
  if (interruptBtn) {
    interruptBtn.disabled = !hasBusy
    interruptBtn.classList.toggle('nb-btn-danger', hasBusy)
  }

  const bannerSlot = document.querySelector<HTMLElement>('[data-ui="banner-slot"]')
  if (bannerSlot) {
    bannerSlot.innerHTML = ''
    if (s.doc.parseError) {
      const err = document.createElement('div')
      err.className = 'nb-banner'
      err.textContent = `Could not parse .ipynb JSON (${s.doc.parseError}). Switch to Source view to repair the file; original contents are preserved.`
      bannerSlot.appendChild(err)
    } else if (s.bannerError) {
      const err = document.createElement('div')
      err.className = 'nb-banner'
      err.textContent = s.bannerError
      bannerSlot.appendChild(err)
    } else if (s.bannerInfo) {
      const info = document.createElement('div')
      info.className = 'nb-banner nb-banner-info'
      info.textContent = s.bannerInfo
      bannerSlot.appendChild(info)
    }
  }
}

function buildToolbar(): HTMLElement {
  const s = state!
  const bar = document.createElement('header')
  bar.className = 'nb-toolbar'

  const left = document.createElement('div')
  left.className = 'nb-toolbar-group'

  const select = document.createElement('select')
  select.className = 'nb-select'
  select.title = 'Select notebook kernel runtime'
  for (const rt of s.runtimes) {
    const opt = document.createElement('option')
    opt.value = rt.id
    opt.textContent = rt.available ? rt.displayName : `${rt.displayName} (unavailable)`
    opt.disabled = !rt.available && rt.id !== s.selectedRuntimeId
    if (rt.id === s.selectedRuntimeId) {
      opt.selected = true
    }
    select.appendChild(opt)
  }
  select.addEventListener('change', () => {
    s.selectedRuntimeId = select.value
    const chosen = s.runtimes.find((r) => r.id === select.value)
    if (chosen) {
      updateNotebookKernelMetadata(chosen)
      s.bannerInfo = chosen.available ? null : (chosen.detail ?? null)
      s.bannerError = null
    }
    render()
  })
  left.appendChild(select)

  const pill = document.createElement('span')
  pill.className = 'nb-kernel-pill'
  const dot = document.createElement('span')
  dot.dataset.ui = 'kernel-dot'
  dot.className = 'nb-dot nb-dot-disconnected'
  const label = document.createElement('span')
  label.dataset.ui = 'kernel-label'
  label.textContent = 'Idle (lazy start)'
  pill.append(dot, label)
  left.appendChild(pill)

  const right = document.createElement('div')
  right.className = 'nb-toolbar-group'

  const makeBtn = (
    text: string,
    onClick: () => void,
    opts?: { className?: string; disabled?: boolean; title?: string; uiKey?: string }
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `nb-btn ${opts?.className ?? ''}`.trim()
    btn.textContent = text
    btn.disabled = Boolean(opts?.disabled)
    if (opts?.title) btn.title = opts.title
    if (opts?.uiKey) btn.dataset.ui = opts.uiKey
    btn.addEventListener('click', onClick)
    return btn
  }

  right.append(
    makeBtn('▶ Run All', () => void runAllCells(), {
      className: 'nb-btn-primary',
      uiKey: 'run-all-btn',
      title: 'Execute every code cell top to bottom'
    }),
    makeBtn('■ Interrupt', () => void interruptKernel(), {
      uiKey: 'interrupt-btn',
      disabled: true,
      title: 'Interrupt running cell'
    }),
    makeBtn('↻ Restart', () => void restartKernel(), {
      title: 'Restart kernel and clear in-memory variables'
    }),
    makeBtn('Clear Outputs', () => clearAllOutputs(), {
      disabled: s.readOnly,
      title: 'Clear all cell outputs'
    }),
    makeBtn('+ Code', () => insertCell(s.doc.cells.length, 'code'), {
      disabled: s.readOnly
    }),
    makeBtn('+ Markdown', () => insertCell(s.doc.cells.length, 'markdown'), {
      disabled: s.readOnly
    })
  )

  bar.append(left, right)
  return bar
}

function buildSubbar(): HTMLElement {
  const s = state!
  const sub = document.createElement('div')
  sub.className = 'nb-subbar'

  const cwdGroup = document.createElement('div')
  cwdGroup.className = 'nb-cwd-group'

  const cwdLabel = document.createElement('span')
  cwdLabel.textContent = 'CWD:'

  const cwdInput = document.createElement('input')
  cwdInput.type = 'text'
  cwdInput.className = 'nb-cwd-input'
  cwdInput.value = s.cwd
  cwdInput.title = 'Working directory used by kernels for relative imports and files'
  cwdInput.setAttribute('list', 'nb-workspace-paths')
  cwdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void applyCwd(cwdInput.value)
    }
  })
  cwdInput.addEventListener('blur', () => {
    if (cwdInput.value.trim() && cwdInput.value.trim() !== s.cwd) {
      void applyCwd(cwdInput.value)
    }
  })

  const datalist = document.createElement('datalist')
  datalist.id = 'nb-workspace-paths'
  for (const ws of s.workspaces) {
    const opt = document.createElement('option')
    opt.value = ws.path
    opt.label = ws.branch ? `${ws.name} (${ws.branch})` : ws.name
    datalist.appendChild(opt)
  }

  cwdGroup.append(cwdLabel, cwdInput, datalist)

  const hints = document.createElement('div')
  hints.className = 'nb-shortcuts-hint'
  hints.innerHTML =
    '<kbd>Shift+Enter</kbd> Run &amp; next &nbsp;·&nbsp; <kbd>⌘/Ctrl+Enter</kbd> Run &nbsp;·&nbsp; <kbd>Alt+Enter</kbd> Run &amp; insert'

  sub.append(cwdGroup, hints)
  return sub
}

function buildCellActions(cell: NotebookCell, index: number): HTMLElement {
  const s = state!
  const actions = document.createElement('div')
  actions.className = 'nb-cell-actions'

  const miniBtn = (
    text: string,
    title: string,
    onClick: () => void,
    disabled = false,
    actionKey?: string
  ): HTMLButtonElement => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'nb-btn nb-btn-ghost'
    b.textContent = text
    b.title = title
    b.disabled = disabled
    if (actionKey) b.dataset.action = actionKey
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      onClick()
    })
    return b
  }

  actions.append(
    miniBtn('↑', 'Move cell up', () => moveCell(cell.id, -1), s.readOnly || index === 0),
    miniBtn(
      '↓',
      'Move cell down',
      () => moveCell(cell.id, 1),
      s.readOnly || index === s.doc.cells.length - 1
    ),
    miniBtn(
      cell.cell_type === 'code' ? 'MD' : 'Code',
      'Toggle cell type (Code / Markdown)',
      () => toggleCellType(cell.id),
      s.readOnly
    ),
    miniBtn('+ Below', 'Insert code cell below', () => insertCell(index + 1, 'code'), s.readOnly)
  )

  if (cell.cell_type === 'code') {
    const clearBtn = miniBtn(
      'Clear',
      'Clear output',
      () => clearCellOutput(cell.id),
      s.readOnly,
      'clear-output'
    )
    clearBtn.style.display = cell.outputs.length > 0 ? '' : 'none'
    actions.append(clearBtn)
  }
  if (cell.cell_type === 'markdown' && !s.editingMarkdownIds.has(cell.id)) {
    actions.append(
      miniBtn(
        'Edit',
        'Edit Markdown source',
        () => {
          s.editingMarkdownIds.add(cell.id)
          render()
          focusCell(cell.id, { scroll: false })
        },
        s.readOnly
      )
    )
  }
  actions.append(miniBtn('✕', 'Delete cell', () => deleteCell(cell.id), s.readOnly))
  return actions
}

function buildCellElement(cell: NotebookCell, index: number, notebookLang: string): HTMLElement {
  const s = state!
  const isRunning = s.runningCellIds.has(cell.id)
  const isActive = s.activeCellId === cell.id

  const card = document.createElement('section')
  card.className = `nb-cell${isActive ? ' is-active' : ''}${isRunning ? ' is-running' : ''}`
  card.dataset.cellId = cell.id
  card.tabIndex = 0
  card.addEventListener('mousedown', () => setActiveCellVisual(cell.id))
  card.addEventListener('focus', () => setActiveCellVisual(cell.id))

  // External left gutter (clean Orca-native spacing; populated for code cells, spacer for Markdown)
  const gutter = document.createElement('div')
  gutter.className = 'nb-cell-gutter'
  if (cell.cell_type === 'code') {
    const countEl = document.createElement('span')
    countEl.className = 'nb-exec-count'
    countEl.textContent = isRunning
      ? '[*]'
      : cell.execution_count !== null
        ? `[${cell.execution_count}]`
        : '[ ]'

    const runBtn = document.createElement('button')
    runBtn.type = 'button'
    runBtn.className = `nb-run-btn${isRunning ? ' is-running' : ''}`
    runBtn.title = isRunning ? 'Interrupt running cell' : 'Run cell (Shift+Enter)'
    runBtn.textContent = isRunning ? '■' : '▷'
    runBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (s.runningCellIds.has(cell.id)) {
        void interruptKernel()
      } else {
        void runCell(cell.id)
      }
    })

    gutter.append(countEl, runBtn)
  }
  card.appendChild(gutter)

  const main = document.createElement('div')
  main.className = 'nb-cell-main'
  main.appendChild(buildCellActions(cell, index))

  // Rendered Markdown cell (borderless native Orca look)
  if (cell.cell_type === 'markdown' && !s.editingMarkdownIds.has(cell.id)) {
    const surface = document.createElement('div')
    surface.className = 'nb-md-surface'

    const preview = document.createElement('div')
    preview.className = 'nb-md-preview'
    preview.innerHTML = renderMarkdown(cell.source)
    preview.addEventListener('dblclick', () => {
      if (s.readOnly) return
      s.editingMarkdownIds.add(cell.id)
      render()
      focusCell(cell.id, { scroll: false })
    })
    preview.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null
      const anchor = target?.closest<HTMLAnchorElement>('a[data-external-href]')
      if (anchor?.dataset.externalHref) {
        e.preventDefault()
        void orca.shell?.openExternal(anchor.dataset.externalHref)
      }
    })
    surface.appendChild(preview)
    main.appendChild(surface)
    card.appendChild(main)
    return card
  }

  // Editing Markdown cell
  if (cell.cell_type === 'markdown') {
    const codeCard = document.createElement('div')
    codeCard.className = 'nb-code-card'

    const textarea = document.createElement('textarea')
    textarea.className = 'nb-md-input'
    textarea.dataset.cellId = cell.id
    textarea.value = cell.source
    textarea.readOnly = s.readOnly
    textarea.spellcheck = true
    textarea.placeholder = 'Write Markdown here… (Shift+Enter to render)'

    textarea.addEventListener('input', () => {
      autoSizeMarkdownTextarea(textarea)
      updateCell(cell.id, (c) => ({ ...c, source: textarea.value }))
    })
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.shiftKey) {
        e.preventDefault()
        e.stopPropagation()
        s.editingMarkdownIds.delete(cell.id)
        render()
        advanceAfterCell(cell.id)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        s.editingMarkdownIds.delete(cell.id)
        render()
        focusCell(cell.id, { scroll: false })
      }
    })
    textarea.addEventListener('blur', () => {
      const latest = s.doc.cells.find((c) => c.id === cell.id)
      if (latest && latest.source.trim().length > 0 && s.editingMarkdownIds.has(cell.id)) {
        s.editingMarkdownIds.delete(cell.id)
        render()
      }
    })

    codeCard.appendChild(textarea)
    main.appendChild(codeCard)
    card.appendChild(main)
    requestAnimationFrame(() => autoSizeMarkdownTextarea(textarea))
    return card
  }

  // Code cell with pixel-aligned syntax-highlighted backdrop + transparent editable textarea
  const codeCard = document.createElement('div')
  codeCard.className = 'nb-code-card'

  const editorWrap = document.createElement('div')
  editorWrap.className = `nb-code-editor${s.wordWrap ? ' is-wrap' : ''}`

  const pre = document.createElement('pre')
  pre.className = 'nb-code-highlight'
  pre.setAttribute('aria-hidden', 'true')
  const codeEl = document.createElement('code')
  renderCodeBackdrop(codeEl, cell.source, notebookLang)
  pre.appendChild(codeEl)

  const textarea = document.createElement('textarea')
  textarea.className = 'nb-code-input'
  textarea.dataset.cellId = cell.id
  textarea.value = cell.source
  textarea.readOnly = s.readOnly
  textarea.spellcheck = false
  textarea.autocapitalize = 'off'
  textarea.autocomplete = 'off'
  textarea.placeholder = `Write ${notebookLang} code… (Shift+Enter to run)`

  textarea.addEventListener('input', () => {
    renderCodeBackdrop(codeEl, textarea.value, notebookLang)
    pre.scrollLeft = textarea.scrollLeft
    updateCell(cell.id, (c) => ({ ...c, source: textarea.value }))
  })
  textarea.addEventListener('scroll', () => {
    pre.scrollLeft = textarea.scrollLeft
  })

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      e.stopPropagation()
      void runCell(cell.id)
      advanceAfterCell(cell.id)
      return
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      e.stopPropagation()
      void runCell(cell.id)
      return
    }
    if (e.key === 'Enter' && e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      void runCell(cell.id)
      if (!s.readOnly) {
        const currentIdx = s.doc.cells.findIndex((c) => c.id === cell.id)
        insertCell(currentIdx + 1, 'code')
      }
      return
    }
    if (e.key === 'Tab' && !s.readOnly) {
      e.preventDefault()
      const start = textarea.selectionStart
      const end = textarea.selectionEnd
      const val = textarea.value
      textarea.value = `${val.slice(0, start)}  ${val.slice(end)}`
      textarea.selectionStart = textarea.selectionEnd = start + 2
      renderCodeBackdrop(codeEl, textarea.value, notebookLang)
      updateCell(cell.id, (c) => ({ ...c, source: textarea.value }))
    }
  })

  editorWrap.append(pre, textarea)
  codeCard.appendChild(editorWrap)

  // Subtle bottom-right language & duration indicator
  const footerMeta = document.createElement('div')
  footerMeta.className = 'nb-cell-footer-meta'
  const durEl = document.createElement('span')
  durEl.className = 'nb-duration'
  const duration = s.cellDurations.get(cell.id)
  durEl.textContent =
    duration === undefined ? '' : duration < 1000 ? `${duration} ms` : `${(duration / 1000).toFixed(2)} s`
  const langEl = document.createElement('span')
  langEl.textContent = notebookLang
  footerMeta.append(durEl, langEl)
  codeCard.appendChild(footerMeta)

  main.appendChild(codeCard)

  if (cell.outputs.length > 0) {
    main.appendChild(renderOutputs(cell.outputs))
  }

  card.appendChild(main)
  return card
}

function handleDocumentKeydown(e: KeyboardEvent): void {
  if (!state || !state.activeCellId) return
  const target = e.target as HTMLElement | null
  if (
    target &&
    (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT')
  ) {
    return
  }

  const idx = state.doc.cells.findIndex((c) => c.id === state!.activeCellId)
  if (idx === -1) return
  const activeCell = state.doc.cells[idx]

  if (e.key === 'Enter' && e.shiftKey) {
    e.preventDefault()
    if (activeCell.cell_type === 'code') {
      void runCell(activeCell.id)
    }
    advanceAfterCell(activeCell.id)
    return
  }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    if (activeCell.cell_type === 'code') {
      void runCell(activeCell.id)
    }
    return
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (activeCell.cell_type === 'markdown' && !state.readOnly) {
      e.preventDefault()
      state.editingMarkdownIds.add(activeCell.id)
      render()
      focusCell(activeCell.id, { scroll: false })
    } else if (activeCell.cell_type === 'code') {
      e.preventDefault()
      focusCell(activeCell.id, { scroll: false })
    }
    return
  }
  if (e.key === 'ArrowDown' && idx + 1 < state.doc.cells.length) {
    e.preventDefault()
    focusCell(state.doc.cells[idx + 1].id, { scroll: true })
    return
  }
  if (e.key === 'ArrowUp' && idx > 0) {
    e.preventDefault()
    focusCell(state.doc.cells[idx - 1].id, { scroll: true })
  }
}

function render(): void {
  const root = document.getElementById('app')
  if (!root || !state) return
  const s = state

  const focusedEl = document.activeElement as HTMLElement | null
  const focusedTextareaId =
    focusedEl?.tagName === 'TEXTAREA' ? (focusedEl as HTMLTextAreaElement).dataset.cellId : undefined
  const focusedCardId =
    !focusedTextareaId && focusedEl?.classList.contains('nb-cell')
      ? focusedEl.dataset.cellId
      : undefined
  const selStart =
    focusedEl?.tagName === 'TEXTAREA' ? (focusedEl as HTMLTextAreaElement).selectionStart : 0
  const selEnd =
    focusedEl?.tagName === 'TEXTAREA' ? (focusedEl as HTMLTextAreaElement).selectionEnd : 0
  const prevScroll = root.querySelector('.nb-canvas')?.scrollTop ?? 0

  root.innerHTML = ''
  root.appendChild(buildToolbar())
  root.appendChild(buildSubbar())

  const bannerSlot = document.createElement('div')
  bannerSlot.dataset.ui = 'banner-slot'
  root.appendChild(bannerSlot)

  const canvas = document.createElement('main')
  canvas.className = 'nb-canvas'

  const list = document.createElement('div')
  list.className = 'nb-cells'

  const activeRuntime = s.runtimes.find((r) => r.id === s.selectedRuntimeId)
  const displayLang = activeRuntime?.language || inferNotebookLanguage(s.doc)

  if (s.doc.cells.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'nb-empty'
    empty.innerHTML = '<h3>Empty Notebook</h3><p>Add a code or Markdown cell to start running.</p>'
    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = 'nb-btn nb-btn-primary'
    addBtn.textContent = '+ Add Code Cell'
    addBtn.disabled = s.readOnly
    addBtn.addEventListener('click', () => insertCell(0, 'code'))
    empty.appendChild(addBtn)
    list.appendChild(empty)
  } else {
    s.doc.cells.forEach((cell, idx) => {
      list.appendChild(buildCellElement(cell, idx, displayLang))
    })

    if (!s.readOnly) {
      const addBar = document.createElement('div')
      addBar.className = 'nb-add-bar'
      const addCode = document.createElement('button')
      addCode.type = 'button'
      addCode.className = 'nb-btn'
      addCode.textContent = '+ Code Cell'
      addCode.addEventListener('click', () => insertCell(s.doc.cells.length, 'code'))
      const addMd = document.createElement('button')
      addMd.type = 'button'
      addMd.className = 'nb-btn'
      addMd.textContent = '+ Markdown Cell'
      addMd.addEventListener('click', () => insertCell(s.doc.cells.length, 'markdown'))
      addBar.append(addCode, addMd)
      list.appendChild(addBar)
    }
  }

  canvas.appendChild(list)
  root.appendChild(canvas)
  canvas.scrollTop = prevScroll
  syncToolbarUi()

  if (focusedTextareaId) {
    const nextTextarea = root.querySelector<HTMLTextAreaElement>(
      `textarea[data-cell-id="${CSS.escape(focusedTextareaId)}"]`
    )
    if (nextTextarea) {
      nextTextarea.focus({ preventScroll: true })
      nextTextarea.setSelectionRange(selStart, selEnd)
    }
  } else if (focusedCardId) {
    const nextCard = root.querySelector<HTMLElement>(
      `.nb-cell[data-cell-id="${CSS.escape(focusedCardId)}"]`
    )
    nextCard?.focus({ preventScroll: true })
  }
}

async function boot(): Promise<void> {
  docSession = await startNotebookSync()
  const initialDoc = docSession.value
  const notebookLang = inferNotebookLanguage(initialDoc)

  state = {
    doc: initialDoc,
    readOnly: docSession.readOnly,
    runtimes: [
      {
        id: 'bun',
        engine: 'bun',
        kernelName: 'bun',
        displayName: 'Bun (JS/TS)',
        language: 'typescript',
        version: null,
        executablePath: null,
        available: true
      }
    ],
    selectedRuntimeId: 'bun',
    session: null,
    workspaces: [],
    cwd: '',
    activeCellId: initialDoc.cells[0]?.id ?? null,
    editingMarkdownIds: new Set(),
    runningCellIds: new Set(),
    runningAll: false,
    cellDurations: new Map(),
    wordWrap: false,
    bannerError: null,
    bannerInfo: null
  }

  document.addEventListener('keydown', handleDocumentKeydown)
  render()

  // Sync syntax colors with Orca's active theme immediately and whenever the user switches themes.
  void syncActiveSyntaxTheme()
  orca.on('theme', ({ colorScheme }) => {
    void syncActiveSyntaxTheme(colorScheme)
  })

  // Sync Orca editor font settings.
  if (orca.host.has('editor.readTypography')) {
    void orca.host
      .call('editor.readTypography')
      .then((typo) => {
        applyTypography(typo)
        render()
      })
      .catch(() => {})
    orca.on('editor.typography.changed', (typo) => {
      applyTypography(typo)
      render()
    })
  }

  // Subscribe to outside document changes (3-way merged by sync.ts).
  docSession.onReplace((nextDoc) => {
    if (!state) return
    state.doc = nextDoc
    render()
  })

  // Subscribe to live worker streaming events.
  orca.plugin.on('notebook.event', handleWorkerEvent)

  // Bootstrap runtime catalog + active workspace cwd from the trusted worker.
  try {
    const bootRes = await orca.plugin.request('notebook.bootstrap', {
      sessionId: tabSessionId,
      preferredLanguage: notebookLang,
      preferredKernelName: initialDoc.metadata.kernelspec?.name
    })
    if (!state) return
    state.runtimes = bootRes.runtimes
    state.selectedRuntimeId = bootRes.recommendedRuntimeId
    state.workspaces = bootRes.workspaces
    state.cwd = bootRes.session?.cwd ?? bootRes.defaultCwd
    if (bootRes.session) {
      applySessionSnapshot(bootRes.session)
    }

    const chosen = bootRes.runtimes.find((r) => r.id === state!.selectedRuntimeId)
    if (chosen && !chosen.available) {
      state.bannerError = chosen.detail ?? `${chosen.displayName} is not available on this machine.`
    }
    render()
  } catch (error) {
    if (state) {
      state.bannerError = `Worker bootstrap failed: ${error instanceof Error ? error.message : String(error)}`
      render()
    }
  }

  const cleanup = (): void => {
    clearAllRunTrackers('interrupted')
    void orca.plugin.request('notebook.disposeSession', { sessionId: tabSessionId }).catch(() => {})
  }
  window.addEventListener('pagehide', cleanup)
  window.addEventListener('beforeunload', cleanup)
}

void boot()
