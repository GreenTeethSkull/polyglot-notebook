// Phase 1 KernelAdapter: spawns and supervises a persistent `bun run runners/bun-runner.ts`
// child process per notebook session, communicating over dedicated fd 3 NDJSON frames.

import { spawn, type ChildProcess } from 'node:child_process'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  splitLines,
  type DisplayDataOutput,
  type ErrorOutput,
  type ExecuteResultOutput,
  type MimeBundle,
  type NotebookOutput,
  type StreamOutput
} from '../shared/nbformat.ts'
import type { KernelState } from '../shared/protocol.ts'
import type {
  KernelAdapter,
  KernelEventCallbacks,
  KernelSession,
  KernelStartOptions
} from './kernel-adapter.ts'
import { buildAugmentedPath } from './runtime-discovery.ts'

const STARTUP_TIMEOUT_MS = 15_000
const SHUTDOWN_GRACE_MS = 3_000
const INTERRUPT_ESCALATE_MS = 2_000
const STDERR_TAIL_LIMIT = 4_000

type RunnerFrame =
  | { type: 'ready'; bunVersion?: string; cwd?: string; pid?: number }
  | { type: 'stream'; runId: string | null; name: 'stdout' | 'stderr'; text: string }
  | {
      type: 'execute_result'
      runId: string | null
      execution_count: number
      data: MimeBundle
      metadata?: Record<string, unknown>
    }
  | {
      type: 'display_data'
      runId: string | null
      data: MimeBundle
      metadata?: Record<string, unknown>
    }
  | { type: 'clear_output'; runId: string | null; wait?: boolean }
  | {
      type: 'error'
      runId: string | null
      ename: string
      evalue: string
      traceback: string[]
    }
  | {
      type: 'done'
      runId: string
      status: 'ok' | 'error' | 'interrupted'
      execution_count: number
      durationMs: number
    }

function resolveRunnerScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(currentDir, '..', 'runners', 'bun-runner.ts')
}

type PendingRun = {
  runId: string
  timeoutMs: number
  timeoutHandle: ReturnType<typeof setTimeout> | null
  startedAt: number
}

class BunKernelSession implements KernelSession {
  readonly engine = 'bun' as const
  readonly runtimeId = 'bun'
  readonly language = 'typescript'
  private _state: KernelState = 'starting'
  private _executionCount = 0
  private _version: string | null = null
  private _cwd: string
  private readonly child: ChildProcess
  private readonly callbacks: KernelEventCallbacks
  private readonly pendingRuns: PendingRun[] = []
  private stopping = false
  private exited = false
  private exitPromise: Promise<void>
  private stderrTail = ''

  constructor(
    child: ChildProcess,
    cwd: string,
    callbacks: KernelEventCallbacks,
    version: string | null
  ) {
    this.child = child
    this._cwd = cwd
    this.callbacks = callbacks
    this._version = version
    this._state = 'idle'
    this.exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null) {
        this.exited = true
        resolve()
        return
      }
      child.once('close', () => {
        this.exited = true
        resolve()
      })
    })
  }

  get displayName(): string {
    return this._version ? `Bun ${this._version} (JS/TS)` : 'Bun (JS/TS)'
  }

  get state(): KernelState {
    return this._state
  }

  get executionCount(): number {
    return this._executionCount
  }

  get version(): string | null {
    return this._version
  }

  get cwd(): string {
    return this._cwd
  }

  private setState(next: KernelState, detail?: string | null): void {
    if (this._state === next && detail === undefined) {
      return
    }
    this._state = next
    this.callbacks.onStateChange(next, detail)
  }

  private currentRunId(): string | null {
    return this.pendingRuns[0]?.runId ?? null
  }

  /** Called by the adapter's NDJSON reader for each protocol frame from fd 3. */
  handleFrame(frame: RunnerFrame): void {
    if (this.stopping) {
      return
    }
    switch (frame.type) {
      case 'ready':
        return
      case 'stream': {
        const runId = frame.runId ?? this.currentRunId()
        if (!runId) return
        const out: StreamOutput = {
          output_type: 'stream',
          name: frame.name === 'stderr' ? 'stderr' : 'stdout',
          text: splitLines(frame.text)
        }
        this.callbacks.onOutput(runId, out)
        return
      }
      case 'execute_result': {
        const runId = frame.runId ?? this.currentRunId()
        if (!runId) return
        const out: ExecuteResultOutput = {
          output_type: 'execute_result',
          execution_count: frame.execution_count,
          data: frame.data,
          metadata: {}
        }
        this.callbacks.onOutput(runId, out)
        return
      }
      case 'display_data': {
        const runId = frame.runId ?? this.currentRunId()
        if (!runId) return
        const out: DisplayDataOutput = {
          output_type: 'display_data',
          data: frame.data,
          metadata: {}
        }
        this.callbacks.onOutput(runId, out)
        return
      }
      case 'clear_output': {
        const runId = frame.runId ?? this.currentRunId()
        if (!runId) return
        this.callbacks.onClearOutput(runId, Boolean(frame.wait))
        return
      }
      case 'error': {
        const runId = frame.runId ?? this.currentRunId()
        if (!runId) return
        const out: ErrorOutput = {
          output_type: 'error',
          ename: frame.ename || 'Error',
          evalue: frame.evalue || '',
          traceback: Array.isArray(frame.traceback) ? frame.traceback : []
        }
        this.callbacks.onOutput(runId, out)
        return
      }
      case 'done': {
        this._executionCount = frame.execution_count
        const idx = this.pendingRuns.findIndex((r) => r.runId === frame.runId)
        if (idx !== -1) {
          const [finished] = this.pendingRuns.splice(idx, 1)
          if (finished.timeoutHandle) {
            clearTimeout(finished.timeoutHandle)
          }
        }
        // Arm timeout for the next queued cell now that it is actively executing.
        this.armHeadTimeout()
        this.callbacks.onDone({
          runId: frame.runId,
          status: frame.status,
          executionCount: frame.execution_count,
          durationMs: frame.durationMs
        })
        this.setState(this.pendingRuns.length > 0 ? 'busy' : 'idle')
      }
    }
  }

  /** Forward fallback OS stdout/stderr from native libraries or subprocesses. */
  handleRawStream(name: 'stdout' | 'stderr', text: string): void {
    if (name === 'stderr') {
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_LIMIT)
    }
    const runId = this.currentRunId()
    if (!runId || this.stopping) {
      return
    }
    const out: NotebookOutput = {
      output_type: 'stream',
      name,
      text: splitLines(text)
    }
    this.callbacks.onOutput(runId, out)
  }

  /** Called when the child process terminates unexpectedly. */
  handleUnexpectedExit(code: number | null, signal: string | null): void {
    if (this.stopping) {
      return
    }
    const detail =
      this.stderrTail.trim() ||
      (signal
        ? `Bun kernel terminated by signal ${signal}.`
        : `Bun kernel exited unexpectedly with code ${code ?? 'unknown'}.`)

    const orphaned = this.pendingRuns.splice(0, this.pendingRuns.length)
    for (const run of orphaned) {
      if (run.timeoutHandle) {
        clearTimeout(run.timeoutHandle)
      }
      this.callbacks.onOutput(run.runId, {
        output_type: 'error',
        ename: 'KernelExitedError',
        evalue: detail,
        traceback: [detail]
      })
      this.callbacks.onDone({
        runId: run.runId,
        status: 'error',
        executionCount: this._executionCount,
        durationMs: Date.now() - run.startedAt
      })
    }
    this.setState('error', detail)
  }

  private writeCommand(cmd: Record<string, unknown>): void {
    if (this.exited || !this.child.stdin) {
      throw new Error('Bun kernel is not running.')
    }
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`)
  }

  private armHeadTimeout(): void {
    const head = this.pendingRuns[0]
    if (!head || head.timeoutHandle || head.timeoutMs <= 0) {
      return
    }
    head.startedAt = Date.now()
    head.timeoutHandle = setTimeout(() => {
      this.handleRunTimeout(head.runId, head.timeoutMs)
    }, head.timeoutMs)
  }

  execute(runId: string, code: string, timeoutMs: number): void {
    if (this.exited) {
      this.callbacks.onOutput(runId, {
        output_type: 'error',
        ename: 'KernelNotRunningError',
        evalue: 'Bun kernel process has exited. Restart the kernel to run cells.',
        traceback: ['KernelNotRunningError: Bun kernel process has exited.']
      })
      this.callbacks.onDone({
        runId,
        status: 'error',
        executionCount: this._executionCount,
        durationMs: 0
      })
      return
    }

    this.pendingRuns.push({
      runId,
      timeoutMs,
      timeoutHandle: null,
      startedAt: Date.now()
    })
    if (this.pendingRuns.length === 1) {
      this.armHeadTimeout()
    }
    this.setState('busy')
    this.writeCommand({ op: 'execute', runId, code })
  }

  private handleRunTimeout(runId: string, timeoutMs: number): void {
    const idx = this.pendingRuns.findIndex((r) => r.runId === runId)
    if (idx === -1) {
      return
    }
    const [timedOut] = this.pendingRuns.splice(idx, 1)
    if (timedOut.timeoutHandle) {
      clearTimeout(timedOut.timeoutHandle)
    }
    const msg = `Cell execution timed out after ${Math.round(timeoutMs / 1000)}s.`
    this.callbacks.onOutput(runId, {
      output_type: 'error',
      ename: 'ExecutionTimeoutError',
      evalue: msg,
      traceback: [`ExecutionTimeoutError: ${msg}`]
    })
    this.callbacks.onDone({
      runId,
      status: 'timeout',
      executionCount: this._executionCount,
      durationMs: Date.now() - timedOut.startedAt
    })
    void this.interrupt()
  }

  setCwd(cwd: string): boolean {
    this._cwd = cwd
    if (!this.exited) {
      this.writeCommand({ op: 'chdir', cwd })
    }
    return true
  }

  async interrupt(): Promise<void> {
    if (this.exited || this.pendingRuns.length === 0) {
      return
    }
    const targetRunId = this.pendingRuns[0]?.runId
    // Step 1: Soft SIGINT lets async promises abort cleanly without losing session variables.
    this.child.kill('SIGINT')

    // Step 2: If a synchronous infinite loop (e.g. while(true){}) blocks JS from seeing SIGINT,
    // wait briefly and force-kill so the user can restart cleanly.
    await new Promise<void>((resolve) => {
      const checkTimer = setTimeout(() => {
        const stillStuck = this.pendingRuns.some((r) => r.runId === targetRunId)
        if (stillStuck && !this.exited) {
          this.callbacks.onLog?.('Bun kernel did not respond to SIGINT; terminating stuck process.')
          this.stopping = true
          const stuck = this.pendingRuns.splice(0, this.pendingRuns.length)
          for (const run of stuck) {
            if (run.timeoutHandle) clearTimeout(run.timeoutHandle)
            this.callbacks.onOutput(run.runId, {
              output_type: 'error',
              ename: 'KernelInterruptError',
              evalue: 'Execution interrupted (kernel process terminated due to blocking loop).',
              traceback: [
                'KernelInterruptError: Execution interrupted. Kernel stopped; restart or run a cell to start a fresh Bun session.'
              ]
            })
            this.callbacks.onDone({
              runId: run.runId,
              status: 'interrupted',
              executionCount: this._executionCount,
              durationMs: Date.now() - run.startedAt
            })
          }
          this.child.kill('SIGKILL')
          this.setState('disconnected', 'Kernel stopped after hard interrupt.')
        }
        resolve()
      }, INTERRUPT_ESCALATE_MS)
      // Resolve early if the cell completes before the grace window.
      const poll = setInterval(() => {
        if (this.exited || !this.pendingRuns.some((r) => r.runId === targetRunId)) {
          clearTimeout(checkTimer)
          clearInterval(poll)
          resolve()
        }
      }, 50)
    })
  }

  async shutdown(): Promise<void> {
    this.stopping = true
    for (const run of this.pendingRuns.splice(0, this.pendingRuns.length)) {
      if (run.timeoutHandle) {
        clearTimeout(run.timeoutHandle)
      }
    }
    if (this.exited) {
      this.setState('disconnected')
      return
    }
    try {
      this.child.stdin?.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
      this.child.stdin?.end()
    } catch {
      // Ignore write-after-end races.
    }
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        if (!this.exited) {
          this.child.kill('SIGKILL')
        }
        resolve()
      }, SHUTDOWN_GRACE_MS)
      void this.exitPromise.then(() => {
        clearTimeout(killTimer)
        resolve()
      })
    })
    this.setState('disconnected')
  }
}

export class BunKernelAdapter implements KernelAdapter {
  readonly engine = 'bun' as const

  start(options: KernelStartOptions): Promise<KernelSession> {
    const runnerPath = resolveRunnerScriptPath()
    const env = {
      ...process.env,
      PATH: buildAugmentedPath(process.env.PATH),
      POLYGLOT_PROTOCOL_FD: '3'
    }

    const child = spawn(options.executablePath, ['run', runnerPath], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    // Prevent unhandled stream errors from crashing the plugin worker.
    for (const stream of [child.stdin, child.stdout, child.stderr, child.stdio[3]]) {
      stream?.on('error', () => {})
    }

    return new Promise<KernelSession>((resolve, reject) => {
      let settled = false
      let session: BunKernelSession | null = null
      let protocolBuf = ''
      let startupStderr = ''

      const failStart = (message: string): void => {
        if (!settled) {
          settled = true
          clearTimeout(readyTimer)
          child.kill('SIGKILL')
          reject(new Error(message))
        }
      }

      const readyTimer = setTimeout(() => {
        failStart(
          `Bun kernel did not become ready within ${STARTUP_TIMEOUT_MS / 1000}s.${startupStderr ? `\n${startupStderr.trim()}` : ''}`
        )
      }, STARTUP_TIMEOUT_MS)

      const protocolStream = child.stdio[3] as NodeJS.ReadableStream | null
      if (!protocolStream) {
        failStart('Failed to open protocol pipe (fd 3) for Bun runner.')
        return
      }
      protocolStream.setEncoding?.('utf8')
      protocolStream.on('data', (chunk: string | Uint8Array) => {
        protocolBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        let nl = protocolBuf.indexOf('\n')
        while (nl !== -1) {
          const line = protocolBuf.slice(0, nl).trim()
          protocolBuf = protocolBuf.slice(nl + 1)
          if (line.length > 0) {
            try {
              const frame = JSON.parse(line) as RunnerFrame
              if (!settled && frame.type === 'ready') {
                settled = true
                clearTimeout(readyTimer)
                session = new BunKernelSession(
                  child,
                  frame.cwd ?? options.cwd,
                  options.callbacks,
                  frame.bunVersion ?? null
                )
                resolve(session)
              } else if (session) {
                session.handleFrame(frame)
              }
            } catch (err) {
              options.callbacks.onLog?.(
                `Dropped unreadable Bun runner frame: ${err instanceof Error ? err.message : String(err)}`
              )
            }
          }
          nl = protocolBuf.indexOf('\n')
        }
      })

      child.stdout?.setEncoding?.('utf8')
      child.stdout?.on('data', (chunk: string | Uint8Array) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        session?.handleRawStream('stdout', text)
      })

      child.stderr?.setEncoding?.('utf8')
      child.stderr?.on('data', (chunk: string | Uint8Array) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        if (!settled) {
          startupStderr = (startupStderr + text).slice(-STDERR_TAIL_LIMIT)
        } else {
          session?.handleRawStream('stderr', text)
        }
      })

      child.once('error', (error: Error) => {
        if (!settled) {
          failStart(`Failed to spawn Bun (${options.executablePath}): ${error.message}`)
        } else {
          session?.handleUnexpectedExit(null, error.message)
        }
      })

      child.once('close', (code: number | null, signal: string | null) => {
        if (!settled) {
          failStart(
            startupStderr.trim() ||
              `Bun kernel exited before becoming ready (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`
          )
        } else {
          session?.handleUnexpectedExit(code, signal)
        }
      })
    })
  }
}
