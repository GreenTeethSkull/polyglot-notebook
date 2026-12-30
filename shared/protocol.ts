// Typed RPC & streaming event contract between the Custom Editor frame and the Trusted Worker.
// Declared once here so both `editor/*` and `src/*` share full type safety via `orca`.

import {
  inferNotebookLanguage,
  type NotebookDocument,
  type NotebookOutput
} from './nbformat.ts'

export type KernelState = 'disconnected' | 'starting' | 'idle' | 'busy' | 'error'

export type RuntimeDescriptor = {
  id: string
  engine: 'bun' | 'jupyter'
  /** Canonical Jupyter kernelspec folder name (e.g. 'bun', 'rust', 'ir', 'tslab', 'jslab'). */
  kernelName: string
  displayName: string
  language: string
  version: string | null
  executablePath: string | null
  available: boolean
  /** Human-readable hint when a runtime is missing or unavailable. */
  detail?: string
}

export type SessionSnapshot = {
  sessionId: string
  runtimeId: string
  displayName: string
  language: string
  state: KernelState
  /** Monotonically increasing sequence number so stale RPC ACKs never overwrite newer push events. */
  stateSeq: number
  cwd: string
  executionCount: number
  runtimeVersion?: string | null
  lastError?: string | null
}

export type RunStateSnapshot = {
  runId: string
  cellId: string
  done: boolean
  status?: 'ok' | 'error' | 'interrupted' | 'timeout'
  executionCount?: number
  durationMs?: number
  outputs: NotebookOutput[]
  cleared: boolean
}

export type WorkspaceOption = {
  id: string
  name: string
  path: string
  branch: string | null
  focused: boolean
}

export type SyntaxThemePalette = {
  themeName: string
  comment: string
  commentItalic: boolean
  keyword: string
  operator: string
  string: string
  escape: string
  number: string
  constant: string
  function: string
  type: string
  property: string
  decorator: string
  punctuation: string
  variable: string
  invalid: string
}

export type BootstrapRequest = {
  sessionId: string
  preferredLanguage?: string
  preferredKernelName?: string
}

/**
 * Builds a strict `JsonValue`-safe payload for `notebook.bootstrap`.
 * Orca validates `plugin.request` inputs against `JsonValue`, which rejects explicit `undefined`
 * properties preserved across structured-clone IPC (e.g. `.ipynb` files without `kernelspec.name`).
 */
export function buildBootstrapRequest(
  sessionId: string,
  doc: NotebookDocument,
  preferredLanguage?: string
): BootstrapRequest {
  const lang = (preferredLanguage ?? inferNotebookLanguage(doc)).trim()
  const rawKernelName = doc.metadata.kernelspec?.name
  const preferredKernelName =
    typeof rawKernelName === 'string' && rawKernelName.trim().length > 0
      ? rawKernelName.trim()
      : undefined

  return {
    sessionId,
    ...(lang.length > 0 ? { preferredLanguage: lang } : {}),
    ...(preferredKernelName !== undefined ? { preferredKernelName } : {})
  }
}

export type BootstrapResult = {
  runtimes: RuntimeDescriptor[]
  recommendedRuntimeId: string
  defaultCwd: string
  workspaces: WorkspaceOption[]
  session: SessionSnapshot | null
}

export type ExecuteRequest = {
  sessionId: string
  cellId: string
  code: string
  runtimeId: string
  cwd?: string
  timeoutMs?: number
}

export type ExecuteAck = {
  runId: string
  session: SessionSnapshot
}

export type SessionStreamEvent =
  | {
      kind: 'state'
      sessionId: string
      session: SessionSnapshot
    }
  | {
      kind: 'output'
      sessionId: string
      runId: string
      cellId: string
      output: NotebookOutput
    }
  | {
      kind: 'clear_output'
      sessionId: string
      runId: string
      cellId: string
      wait: boolean
    }
  | {
      kind: 'done'
      sessionId: string
      runId: string
      cellId: string
      status: 'ok' | 'error' | 'interrupted' | 'timeout'
      executionCount: number
      durationMs: number
    }

declare module 'orca' {
  interface PluginRequests {
    'notebook.bootstrap': {
      input: BootstrapRequest
      output: BootstrapResult
    }
    'notebook.startSession': {
      input: { sessionId: string; runtimeId: string; cwd?: string }
      output: SessionSnapshot
    }
    'notebook.execute': {
      input: ExecuteRequest
      output: ExecuteAck
    }
    'notebook.interrupt': {
      input: { sessionId: string }
      output: { ok: boolean; activeRunIds: string[]; session: SessionSnapshot | null }
    }
    'notebook.getRunState': {
      input: { sessionId: string; runId: string }
      output: { run: RunStateSnapshot | null; session: SessionSnapshot | null }
    }
    'notebook.resolveTheme': {
      input: {
        colorScheme: 'dark' | 'light'
        background?: string
        primary?: string
        card?: string
        foreground?: string
      }
      output: SyntaxThemePalette
    }
    'notebook.restart': {
      input: { sessionId: string; runtimeId?: string; cwd?: string }
      output: SessionSnapshot
    }
    'notebook.disposeSession': {
      input: { sessionId: string }
      output: { ok: boolean }
    }
    'notebook.setCwd': {
      input: { sessionId: string; cwd: string }
      output: { ok: boolean; cwd: string; restarted: boolean; session: SessionSnapshot | null }
    }
  }

  interface PluginPanelEvents {
    'notebook.event': SessionStreamEvent
  }
}
