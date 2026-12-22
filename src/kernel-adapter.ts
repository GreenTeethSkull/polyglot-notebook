// Execution adapter interfaces shared by Phase 1 (Bun) and Phase 2 (Pure-TS Jupyter ZMTP).
// Both Bun and standard Jupyter kernels (Rust, R, Node.js jslab/tslab, Python) implement this contract.

import type { NotebookOutput } from '../shared/nbformat.ts'
import type { KernelState } from '../shared/protocol.ts'

export type JupyterKernelSpec = {
  runtimeId: string
  kernelName: string
  displayName: string
  language: string
  argv: string[]
  executablePath: string
  interruptMode: 'signal' | 'message'
  env?: Record<string, string>
}

export type KernelEventCallbacks = {
  onStateChange: (state: KernelState, detail?: string | null) => void
  onOutput: (runId: string, output: NotebookOutput) => void
  onClearOutput: (runId: string, wait: boolean) => void
  onDone: (result: {
    runId: string
    status: 'ok' | 'error' | 'interrupted' | 'timeout'
    executionCount: number
    durationMs: number
  }) => void
  onLog?: (message: string) => void
}

export type KernelStartOptions = {
  executablePath: string
  cwd: string
  callbacks: KernelEventCallbacks
  jupyterSpec?: JupyterKernelSpec
}

export interface KernelSession {
  readonly engine: 'bun' | 'jupyter'
  readonly runtimeId: string
  readonly displayName: string
  readonly language: string
  readonly state: KernelState
  readonly executionCount: number
  readonly version: string | null
  readonly cwd: string

  /** Enqueues a cell execution; outputs arrive through callbacks.onOutput / onDone. */
  execute(runId: string, code: string, timeoutMs: number): void
  /** Updates working directory for subsequent imports and file operations (true if live without restart). */
  setCwd(cwd: string): boolean
  /** Interrupts the currently running cell (SIGINT or Jupyter control interrupt_request). */
  interrupt(): Promise<void>
  /** Shuts down the underlying runtime cleanly. */
  shutdown(): Promise<void>
}

export interface KernelAdapter {
  readonly engine: 'bun' | 'jupyter'
  start(options: KernelStartOptions): Promise<KernelSession>
}
