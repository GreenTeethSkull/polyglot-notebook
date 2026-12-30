// Orca Trusted Worker entry for Polyglot Notebook (Phase 1 + Phase 2).
// Manages persistent per-tab kernel sessions for both the zero-dependency Bun engine
// and standard Jupyter kernels (Rust evcxr_jupyter, R IRkernel, Node.js jslab/tslab, Python)
// via pure-TypeScript ZMTP 3.0.

import { existsSync, statSync } from 'node:fs'
import * as os from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { appendStreamOutput, type NotebookOutput } from '../shared/nbformat.ts'
import '../shared/protocol.ts'
import type {
  BootstrapResult,
  KernelState,
  RunStateSnapshot,
  SessionSnapshot,
  SessionStreamEvent,
  WorkspaceOption
} from '../shared/protocol.ts'
import { BunKernelAdapter } from './bun-kernel-adapter.ts'
import { JupyterKernelAdapter } from './jupyter-kernel-adapter.ts'
import type { KernelSession } from './kernel-adapter.ts'
import { discoverAllRuntimes, selectRecommendedRuntime } from './runtime-discovery.ts'
import { resolveActiveSyntaxTheme } from './theme-resolver.ts'

const MAX_RETAINED_RUNS = 64

type ManagedSession = {
  sessionId: string
  kernel: KernelSession
  stateSeq: number
  lastError: string | null
  runToCell: Map<string, string>
  runLedger: Map<string, RunStateSnapshot>
}

const sessions = new Map<string, ManagedSession>()
/** Serializes concurrent cold starts for the same sessionId so parallel requests never kill each other. */
const startingSessions = new Map<string, Promise<ManagedSession>>()
const bunAdapter = new BunKernelAdapter()
const jupyterAdapter = new JupyterKernelAdapter()
let activeOrca: OrcaWorkerApi | null = null
let runSequence = 0

function nextRunId(): string {
  runSequence += 1
  return `run-${Date.now().toString(36)}-${runSequence.toString(36)}`
}

function toSnapshot(managed: ManagedSession): SessionSnapshot {
  return {
    sessionId: managed.sessionId,
    runtimeId: managed.kernel.runtimeId,
    displayName: managed.kernel.displayName,
    language: managed.kernel.language,
    state: managed.kernel.state,
    stateSeq: managed.stateSeq,
    cwd: managed.kernel.cwd,
    executionCount: managed.kernel.executionCount,
    runtimeVersion: managed.kernel.version,
    lastError: managed.lastError
  }
}

function isExistingDir(dir: string | undefined): dir is string {
  if (!dir) return false
  try {
    return existsSync(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<{
  bunPath: string
  executionTimeoutMs: number
  defaultCwdMode: 'workspace' | 'home'
}> {
  const raw = await orca.settings.get().catch(() => ({} as Record<string, unknown>))
  const bunPath = typeof raw.bunPath === 'string' ? raw.bunPath : ''
  const executionTimeoutMs =
    typeof raw.executionTimeoutMs === 'number' && raw.executionTimeoutMs >= 1000
      ? raw.executionTimeoutMs
      : 60_000
  const defaultCwdMode = raw.defaultCwdMode === 'home' ? 'home' : 'workspace'
  return { bunPath, executionTimeoutMs, defaultCwdMode }
}

async function resolveWorkspaces(
  orca: OrcaWorkerApi,
  defaultCwdMode: 'workspace' | 'home'
): Promise<{ workspaces: WorkspaceOption[]; defaultCwd: string }> {
  const home = os.homedir()
  const workspaces: WorkspaceOption[] = []
  let focusedId: string | undefined

  try {
    const ctx = await orca.host.call('workspace.readContext')
    focusedId = ctx?.workspaceId
  } catch {
    // No workspace focused or host unavailable.
  }

  try {
    const listed = await orca.host.call('workspace.list')
    for (const ws of listed.workspaces) {
      const isLocal = ws.hostId === null || ws.hostId === 'local'
      if (!isLocal || !isExistingDir(ws.path)) continue
      workspaces.push({
        id: ws.id,
        name: ws.name,
        path: ws.path,
        branch: ws.branch ?? null,
        focused: ws.id === focusedId
      })
    }
  } catch {
    // workspace:read unavailable in some test mocks; fallback gracefully.
  }

  const focused = workspaces.find((w) => w.focused) ?? workspaces[0]
  const defaultCwd =
    defaultCwdMode === 'workspace' && focused && isExistingDir(focused.path) ? focused.path : home

  return { workspaces, defaultCwd }
}

function shortKernelLabel(displayName: string): string {
  return displayName.split(/\s+/)[0] || displayName
}

function updateStatusBar(orca: OrcaWorkerApi): void {
  const list = [...sessions.values()]
  if (list.length === 0) {
    void orca.host
      .call('statusBar.update', {
        id: 'kernel-status',
        text: 'Notebook: idle',
        tone: 'neutral',
        tooltip: 'Polyglot Notebook — no active kernel sessions'
      })
      .catch(() => {})
    return
  }

  const busySessions = list.filter((s) => s.kernel.state === 'busy')
  const errorSessions = list.filter((s) => s.kernel.state === 'error')
  const activeSessions = list.filter((s) => s.kernel.state === 'idle' || s.kernel.state === 'busy')

  let text: string
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  if (busySessions.length > 0) {
    text =
      busySessions.length === 1
        ? `${shortKernelLabel(busySessions[0].kernel.displayName)}: running`
        : `Notebooks: ${busySessions.length} running`
    tone = 'accent'
  } else if (errorSessions.length > 0) {
    text =
      errorSessions.length === 1
        ? `${shortKernelLabel(errorSessions[0].kernel.displayName)}: error`
        : `Notebooks: ${errorSessions.length} error`
    tone = 'danger'
  } else if (activeSessions.length === 1) {
    text = `${shortKernelLabel(activeSessions[0].kernel.displayName)}: ready`
    tone = 'success'
  } else {
    const names = [...new Set(activeSessions.map((s) => shortKernelLabel(s.kernel.displayName)))]
      .slice(0, 3)
      .join(', ')
    text = `${activeSessions.length} kernels (${names})`.slice(0, 64)
    tone = 'success'
  }

  const summary = list
    .map((s) => `${s.kernel.displayName} [${s.kernel.state}] (${s.kernel.cwd})`)
    .join(' | ')

  void orca.host
    .call('statusBar.update', {
      id: 'kernel-status',
      text,
      tone,
      tooltip: summary.slice(0, 256)
    })
    .catch(() => {})
}

/**
 * Broadcasts session events to all open Polyglot Notebook editor frames.
 * Every event carries `sessionId` so each frame filters strictly to its own tab,
 * avoiding silent drops if Orca rotates a frame's internal panel id.
 */
function postEvent(orca: OrcaWorkerApi, event: SessionStreamEvent): void {
  try {
    orca.panels.post('notebook.event', event)
  } catch {
    // Ignore transient post failures; the editor reconciles via `notebook.getRunState`.
  }
}

function pruneRunLedger(ledger: Map<string, RunStateSnapshot>): void {
  while (ledger.size > MAX_RETAINED_RUNS) {
    const oldestKey = ledger.keys().next().value
    if (oldestKey === undefined) break
    ledger.delete(oldestKey)
  }
}

async function startOrReplaceSession(
  orca: OrcaWorkerApi,
  options: {
    sessionId: string
    runtimeId: string
    cwd?: string
  }
): Promise<ManagedSession> {
  // Wait for any in-flight start for this session before replacing it.
  const inflight = startingSessions.get(options.sessionId)
  if (inflight) {
    await inflight.catch(() => {})
  }

  const startPromise = (async (): Promise<ManagedSession> => {
    const existing = sessions.get(options.sessionId)
    const previousSeq = existing?.stateSeq ?? 0
    if (existing) {
      sessions.delete(options.sessionId)
      await existing.kernel.shutdown().catch(() => {})
    }

    const settings = await readPluginSettings(orca)
    const { runtimes, jupyterSpecs } = await discoverAllRuntimes({
      configuredBunPath: settings.bunPath
    })
    const runtime = runtimes.find((r) => r.id === options.runtimeId)

    if (!runtime) {
      throw new Error(`Unknown runtime "${options.runtimeId}".`)
    }
    if (!runtime.available || !runtime.executablePath) {
      throw new Error(runtime.detail ?? `Runtime "${runtime.displayName}" is not available.`)
    }

    const { defaultCwd } = await resolveWorkspaces(orca, settings.defaultCwdMode)
    const cwd = isExistingDir(options.cwd) ? options.cwd : defaultCwd

    const runToCell = new Map<string, string>()
    const runLedger = new Map<string, RunStateSnapshot>()
    let managedRef: ManagedSession | null = null

    const callbacks = {
      onStateChange(state: KernelState, detail?: string | null) {
        if (!managedRef) return
        managedRef.stateSeq += 1
        if (detail !== undefined) {
          managedRef.lastError = detail
        } else if (state === 'idle' || state === 'busy') {
          managedRef.lastError = null
        }
        postEvent(orca, {
          kind: 'state',
          sessionId: managedRef.sessionId,
          session: toSnapshot(managedRef)
        })
        updateStatusBar(orca)
      },
      onOutput(runId: string, output: NotebookOutput) {
        if (!managedRef) return
        const cellId = runToCell.get(runId)
        if (!cellId) return
        const entry = runLedger.get(runId)
        if (entry) {
          if (output.output_type === 'stream') {
            entry.outputs = appendStreamOutput(entry.outputs, output.name, output.text.join(''))
          } else {
            entry.outputs = [...entry.outputs, output]
          }
        }
        postEvent(orca, {
          kind: 'output',
          sessionId: managedRef.sessionId,
          runId,
          cellId,
          output
        })
      },
      onClearOutput(runId: string, wait: boolean) {
        if (!managedRef) return
        const cellId = runToCell.get(runId)
        if (!cellId) return
        const entry = runLedger.get(runId)
        if (entry) {
          entry.outputs = []
          entry.cleared = true
        }
        postEvent(orca, {
          kind: 'clear_output',
          sessionId: managedRef.sessionId,
          runId,
          cellId,
          wait
        })
      },
      onDone(result: {
        runId: string
        status: 'ok' | 'error' | 'interrupted' | 'timeout'
        executionCount: number
        durationMs: number
      }) {
        if (!managedRef) return
        const cellId = runToCell.get(result.runId) ?? ''
        runToCell.delete(result.runId)
        const entry = runLedger.get(result.runId)
        if (entry) {
          entry.done = true
          entry.status = result.status
          entry.executionCount = result.executionCount
          entry.durationMs = result.durationMs
        }
        postEvent(orca, {
          kind: 'done',
          sessionId: managedRef.sessionId,
          runId: result.runId,
          cellId,
          status: result.status,
          executionCount: result.executionCount,
          durationMs: result.durationMs
        })
      },
      onLog(message: string) {
        orca.log(`[session:${options.sessionId}] ${message}`)
      }
    }

    let kernel: KernelSession
    if (runtime.engine === 'bun') {
      kernel = await bunAdapter.start({
        executablePath: runtime.executablePath,
        cwd,
        callbacks
      })
    } else {
      const jupyterSpec = jupyterSpecs.get(runtime.id)
      if (!jupyterSpec) {
        throw new Error(`Missing Jupyter kernelspec for "${runtime.id}".`)
      }
      kernel = await jupyterAdapter.start({
        executablePath: jupyterSpec.executablePath,
        cwd,
        callbacks,
        jupyterSpec
      })
    }

    const managed: ManagedSession = {
      sessionId: options.sessionId,
      kernel,
      stateSeq: previousSeq + 1,
      lastError: null,
      runToCell,
      runLedger
    }
    managedRef = managed
    sessions.set(options.sessionId, managed)
    updateStatusBar(orca)

    const snapshot = toSnapshot(managed)
    postEvent(orca, {
      kind: 'state',
      sessionId: managed.sessionId,
      session: snapshot
    })
    return managed
  })()

  startingSessions.set(options.sessionId, startPromise)
  try {
    return await startPromise
  } finally {
    if (startingSessions.get(options.sessionId) === startPromise) {
      startingSessions.delete(options.sessionId)
    }
  }
}

async function ensureSession(
  orca: OrcaWorkerApi,
  options: { sessionId: string; runtimeId: string; cwd?: string }
): Promise<ManagedSession> {
  // If a cold start is already in progress for this session, reuse it rather than killing it!
  const inflight = startingSessions.get(options.sessionId)
  if (inflight) {
    const started = await inflight.catch(() => null)
    if (
      started &&
      started.kernel.runtimeId === options.runtimeId &&
      started.kernel.state !== 'disconnected' &&
      started.kernel.state !== 'error'
    ) {
      return started
    }
  }

  let managed = sessions.get(options.sessionId)
  if (
    !managed ||
    managed.kernel.runtimeId !== options.runtimeId ||
    managed.kernel.state === 'disconnected' ||
    managed.kernel.state === 'error'
  ) {
    managed = await startOrReplaceSession(orca, options)
  } else if (options.cwd && isExistingDir(options.cwd) && options.cwd !== managed.kernel.cwd) {
    const updatedLive = managed.kernel.setCwd(options.cwd)
    if (!updatedLive) {
      managed = await startOrReplaceSession(orca, options)
    }
  }
  return managed
}

export default function activate(orca: OrcaWorkerApi): void {
  activeOrca = orca
  orca.log('Polyglot Notebook worker activated (Bun + Pure-TS Jupyter ZMTP).')
  updateStatusBar(orca)

  orca.panels.handle(
    'notebook.bootstrap',
    async ({ sessionId, preferredLanguage, preferredKernelName }): Promise<BootstrapResult> => {
      const settings = await readPluginSettings(orca)
      const [discovery, workspaceInfo] = await Promise.all([
        discoverAllRuntimes({ configuredBunPath: settings.bunPath }),
        resolveWorkspaces(orca, settings.defaultCwdMode)
      ])
      const existing = sessions.get(sessionId)
      const recommendedRuntimeId = existing
        ? existing.kernel.runtimeId
        : selectRecommendedRuntime(discovery.runtimes, preferredKernelName, preferredLanguage)

      return {
        runtimes: discovery.runtimes,
        recommendedRuntimeId,
        defaultCwd: workspaceInfo.defaultCwd,
        workspaces: workspaceInfo.workspaces,
        session: existing ? toSnapshot(existing) : null
      }
    }
  )

  orca.panels.handle('notebook.startSession', async ({ sessionId, runtimeId, cwd }) => {
    const managed = await startOrReplaceSession(orca, { sessionId, runtimeId, cwd })
    return toSnapshot(managed)
  })

  orca.panels.handle(
    'notebook.execute',
    async ({ sessionId, cellId, code, runtimeId, cwd, timeoutMs }) => {
      const managed = await ensureSession(orca, { sessionId, runtimeId, cwd })
      const settings = await readPluginSettings(orca)
      const effectiveTimeout =
        typeof timeoutMs === 'number' && timeoutMs >= 1000 ? timeoutMs : settings.executionTimeoutMs

      const runId = nextRunId()
      managed.runToCell.set(runId, cellId)
      managed.runLedger.set(runId, {
        runId,
        cellId,
        done: false,
        outputs: [],
        cleared: false
      })
      pruneRunLedger(managed.runLedger)

      // Capture snapshot right after enqueueing; stateSeq ensures a fast completion's newer
      // `state: idle` push is never overwritten by this ACK snapshot.
      managed.kernel.execute(runId, code, effectiveTimeout)
      updateStatusBar(orca)

      return {
        runId,
        session: toSnapshot(managed)
      }
    }
  )

  orca.panels.handle('notebook.getRunState', async ({ sessionId, runId }) => {
    const managed = sessions.get(sessionId)
    if (!managed) {
      return { run: null, session: null }
    }
    const entry = managed.runLedger.get(runId) ?? null
    return {
      run: entry
        ? {
            runId: entry.runId,
            cellId: entry.cellId,
            done: entry.done,
            ...(entry.status !== undefined ? { status: entry.status } : {}),
            ...(entry.executionCount !== undefined ? { executionCount: entry.executionCount } : {}),
            ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
            outputs: entry.outputs,
            cleared: entry.cleared
          }
        : null,
      session: toSnapshot(managed)
    }
  })

  orca.panels.handle('notebook.resolveTheme', async (input) => {
    return resolveActiveSyntaxTheme(input)
  })

  orca.panels.handle('notebook.interrupt', async ({ sessionId }) => {
    const managed = sessions.get(sessionId)
    if (!managed) {
      return { ok: false, activeRunIds: [], session: null }
    }
    await managed.kernel.interrupt()
    managed.stateSeq += 1
    updateStatusBar(orca)
    const snapshot = toSnapshot(managed)
    postEvent(orca, {
      kind: 'state',
      sessionId: managed.sessionId,
      session: snapshot
    })
    return {
      ok: true,
      activeRunIds: [...managed.runToCell.keys()],
      session: snapshot
    }
  })

  orca.panels.handle('notebook.restart', async ({ sessionId, runtimeId, cwd }) => {
    const previous = sessions.get(sessionId)
    const targetRuntime = runtimeId ?? previous?.kernel.runtimeId ?? 'bun'
    const targetCwd = cwd ?? previous?.kernel.cwd
    const managed = await startOrReplaceSession(orca, {
      sessionId,
      runtimeId: targetRuntime,
      cwd: targetCwd
    })
    return toSnapshot(managed)
  })

  orca.panels.handle('notebook.disposeSession', async ({ sessionId }) => {
    const managed = sessions.get(sessionId)
    if (!managed) {
      return { ok: true }
    }
    sessions.delete(sessionId)
    await managed.kernel.shutdown().catch(() => {})
    updateStatusBar(orca)
    return { ok: true }
  })

  orca.panels.handle('notebook.setCwd', async ({ sessionId, cwd }) => {
    if (!isExistingDir(cwd)) {
      throw new Error(`Directory does not exist: ${cwd}`)
    }
    const managed = sessions.get(sessionId)
    if (!managed) {
      return { ok: true, cwd, restarted: false, session: null }
    }
    const updatedLive = managed.kernel.setCwd(cwd)
    if (!updatedLive) {
      const restarted = await startOrReplaceSession(orca, {
        sessionId,
        runtimeId: managed.kernel.runtimeId,
        cwd
      })
      return { ok: true, cwd, restarted: true, session: toSnapshot(restarted) }
    }
    managed.stateSeq += 1
    updateStatusBar(orca)
    return { ok: true, cwd, restarted: false, session: toSnapshot(managed) }
  })

  orca.commands.register('polyglot-notebook.status', async () => {
    const settings = await readPluginSettings(orca)
    const { runtimes } = await discoverAllRuntimes({ configuredBunPath: settings.bunPath })
    const active = [...sessions.values()].map(toSnapshot)
    return {
      activeSessions: active.length,
      sessions: active,
      runtimes: runtimes.map((r) => ({
        id: r.id,
        engine: r.engine,
        displayName: r.displayName,
        language: r.language,
        available: r.available,
        executablePath: r.executablePath
      }))
    }
  })

  orca.commands.register('polyglot-notebook.restartAll', async () => {
    const current = [...sessions.values()]
    let restarted = 0
    for (const managed of current) {
      await startOrReplaceSession(orca, {
        sessionId: managed.sessionId,
        runtimeId: managed.kernel.runtimeId,
        cwd: managed.kernel.cwd
      })
      restarted += 1
    }
    return `Restarted ${restarted} kernel session(s).`
  })
}

export async function deactivate(): Promise<void> {
  const all = [...sessions.values()]
  sessions.clear()
  startingSessions.clear()
  await Promise.all(all.map((s) => s.kernel.shutdown().catch(() => {})))
  if (activeOrca) {
    activeOrca.log('Polyglot Notebook worker deactivated; all kernels shut down.')
    activeOrca = null
  }
}
