// Phase 2 KernelAdapter: Pure-TypeScript Jupyter kernel manager over ZMTP 3.0 (`node:net` + `node:crypto`).
// Launches any local Jupyter kernelspec (Rust evcxr_jupyter, R IRkernel, Node.js jslab/tslab, Python)
// with zero native C++ addons and zero Python dependency.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  normalizeOutput,
  splitLines,
  type NotebookOutput
} from '../shared/nbformat.ts'
import type { KernelState } from '../shared/protocol.ts'
import {
  decodeJupyterMessage,
  encodeJupyterMessage,
  type JupyterMessage
} from './jupyter-wire.ts'
import type {
  JupyterKernelSpec,
  KernelAdapter,
  KernelEventCallbacks,
  KernelSession,
  KernelStartOptions
} from './kernel-adapter.ts'
import { buildAugmentedPath } from './runtime-discovery.ts'
import { ZmtpSocket } from './zmtp.ts'

const STARTUP_TIMEOUT_MS = 25_000
const CONNECT_RETRY_INTERVAL_MS = 80
const SHUTDOWN_GRACE_MS = 2_500
const IOPUB_IDLE_GRACE_MS = 450
const STDERR_TAIL_LIMIT = 4_000

type ConnectionInfo = {
  shell_port: number
  iopub_port: number
  stdin_port: number
  control_port: number
  hb_port: number
  ip: string
  key: string
  transport: 'tcp'
  signature_scheme: 'hmac-sha256'
}

/** Allocates a free ephemeral TCP port on 127.0.0.1. */
function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('Failed to allocate an ephemeral localhost TCP port.'))
      })
    })
  })
}

async function allocatePorts(count: number): Promise<number[]> {
  const ports = new Set<number>()
  let attempts = 0
  while (ports.size < count && attempts < 25) {
    attempts += 1
    ports.add(await reserveFreePort())
  }
  if (ports.size < count) {
    throw new Error('Could not allocate unique ephemeral ports for Jupyter kernel.')
  }
  return [...ports]
}

async function connectWithRetry(
  options: {
    host: string
    port: number
    socketType: 'DEALER' | 'SUB'
    identity?: Uint8Array
    subscribeTopic?: string
  },
  deadlineMs: number,
  isChildAlive: () => boolean
): Promise<ZmtpSocket> {
  let lastError: Error | null = null
  while (Date.now() < deadlineMs) {
    if (!isChildAlive()) {
      throw lastError ?? new Error('Jupyter kernel process exited before opening its sockets.')
    }
    try {
      return await ZmtpSocket.connect({
        ...options,
        connectTimeoutMs: Math.min(2000, Math.max(300, deadlineMs - Date.now()))
      })
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      await new Promise((r) => setTimeout(r, CONNECT_RETRY_INTERVAL_MS))
    }
  }
  throw lastError ?? new Error(`Timed out connecting ${options.socketType} to ${options.host}:${options.port}`)
}

type PendingExecution = {
  runId: string
  code: string
  timeoutMs: number
  msgId: string | null
  startedAt: number
  timeoutHandle: ReturnType<typeof setTimeout> | null
  replyReceived: boolean
  iopubIdle: boolean
  replyStatus: 'ok' | 'error' | 'interrupted' | 'timeout'
  replyExecutionCount: number
  emittedErrorOutput: boolean
  idleGraceTimer: ReturnType<typeof setTimeout> | null
}

class JupyterKernelSession implements KernelSession {
  readonly engine = 'jupyter' as const
  readonly runtimeId: string
  readonly displayName: string
  readonly language: string
  private _state: KernelState = 'idle'
  private _executionCount = 0
  private _version: string | null
  private _cwd: string

  private readonly spec: JupyterKernelSpec
  private readonly child: ChildProcess
  private readonly connectionFile: string
  private readonly key: string
  private readonly jupyterSessionId: string
  private readonly shell: ZmtpSocket
  private readonly iopub: ZmtpSocket
  private readonly control: ZmtpSocket
  private readonly callbacks: KernelEventCallbacks

  private readonly queue: PendingExecution[] = []
  private activeRun: PendingExecution | null = null
  private stopping = false
  private exited = false
  private stderrTail = ''
  private readonly exitPromise: Promise<void>

  constructor(params: {
    spec: JupyterKernelSpec
    child: ChildProcess
    connectionFile: string
    key: string
    jupyterSessionId: string
    cwd: string
    version: string | null
    shell: ZmtpSocket
    iopub: ZmtpSocket
    control: ZmtpSocket
    callbacks: KernelEventCallbacks
  }) {
    this.spec = params.spec
    this.runtimeId = params.spec.runtimeId
    this.displayName = params.spec.displayName
    this.language = params.spec.language
    this.child = params.child
    this.connectionFile = params.connectionFile
    this.key = params.key
    this.jupyterSessionId = params.jupyterSessionId
    this._cwd = params.cwd
    this._version = params.version
    this.shell = params.shell
    this.iopub = params.iopub
    this.control = params.control
    this.callbacks = params.callbacks

    this.exitPromise = new Promise((resolve) => {
      if (params.child.exitCode !== null) {
        this.exited = true
        resolve()
        return
      }
      params.child.once('close', (code, signal) => {
        this.exited = true
        this.cleanupConnectionFile()
        if (!this.stopping) {
          this.handleUnexpectedExit(code, signal)
        }
        resolve()
      })
    })

    this.shell.onMessage((frames) => this.handleShellFrames(frames))
    this.iopub.onMessage((frames) => this.handleIopubFrames(frames))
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

  appendStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_LIMIT)
  }

  private setState(next: KernelState, detail?: string | null): void {
    if (this._state === next && detail === undefined) {
      return
    }
    this._state = next
    this.callbacks.onStateChange(next, detail)
  }

  private cleanupConnectionFile(): void {
    try {
      unlinkSync(this.connectionFile)
    } catch {
      // Already deleted.
    }
  }

  execute(runId: string, code: string, timeoutMs: number): void {
    if (this.exited) {
      const msg = `${this.displayName} kernel has exited. Restart the kernel to run cells.`
      this.callbacks.onOutput(runId, {
        output_type: 'error',
        ename: 'KernelNotRunningError',
        evalue: msg,
        traceback: [msg]
      })
      this.callbacks.onDone({
        runId,
        status: 'error',
        executionCount: this._executionCount,
        durationMs: 0
      })
      return
    }

    this.queue.push({
      runId,
      code,
      timeoutMs,
      msgId: null,
      startedAt: 0,
      timeoutHandle: null,
      replyReceived: false,
      iopubIdle: false,
      replyStatus: 'ok',
      replyExecutionCount: this._executionCount,
      emittedErrorOutput: false,
      idleGraceTimer: null
    })
    this.startNextRunIfIdle()
  }

  private startNextRunIfIdle(): void {
    if (this.activeRun || this.queue.length === 0 || this.exited || this.stopping) {
      return
    }
    const run = this.queue.shift()!
    run.startedAt = Date.now()
    this.activeRun = run
    this.setState('busy')

    const { msgId, frames } = encodeJupyterMessage({
      key: this.key,
      sessionId: this.jupyterSessionId,
      msgType: 'execute_request',
      content: {
        code: run.code,
        silent: false,
        store_history: true,
        user_expressions: {},
        allow_stdin: false,
        stop_on_error: true
      }
    })
    run.msgId = msgId

    if (run.timeoutMs > 0) {
      run.timeoutHandle = setTimeout(() => {
        this.handleRunTimeout(run)
      }, run.timeoutMs)
    }

    try {
      this.shell.sendMultipart(frames)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.callbacks.onOutput(run.runId, {
        output_type: 'error',
        ename: 'KernelSendError',
        evalue: detail,
        traceback: [detail]
      })
      this.finishActiveRun('error', this._executionCount)
    }
  }

  private handleRunTimeout(run: PendingExecution): void {
    if (this.activeRun !== run) return
    const msg = `Cell execution timed out after ${Math.round(run.timeoutMs / 1000)}s.`
    this.callbacks.onOutput(run.runId, {
      output_type: 'error',
      ename: 'ExecutionTimeoutError',
      evalue: msg,
      traceback: [`ExecutionTimeoutError: ${msg}`]
    })
    this.finishActiveRun('timeout', this._executionCount)
    void this.interrupt()
  }

  private handleShellFrames(frames: Uint8Array[]): void {
    let msg: JupyterMessage | null
    try {
      msg = decodeJupyterMessage(frames, this.key)
    } catch (err) {
      this.callbacks.onLog?.(
        `Ignored invalid shell frame: ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }
    if (!msg) return

    if (msg.header.msg_type === 'execute_reply') {
      const run = this.activeRun
      if (!run || msg.parent_header.msg_id !== run.msgId) {
        return
      }
      const rawStatus = String(msg.content.status ?? 'ok')
      const execCount =
        typeof msg.content.execution_count === 'number'
          ? msg.content.execution_count
          : this._executionCount + 1
      this._executionCount = execCount
      run.replyExecutionCount = execCount
      run.replyReceived = true
      run.replyStatus =
        rawStatus === 'error'
          ? 'error'
          : rawStatus === 'abort' || rawStatus === 'aborted'
            ? 'interrupted'
            : 'ok'

      // Some kernels omit a separate iopub error frame and include ename/evalue only on execute_reply.
      if (rawStatus === 'error' && !run.emittedErrorOutput) {
        const ename = typeof msg.content.ename === 'string' ? msg.content.ename : 'Error'
        const evalue = typeof msg.content.evalue === 'string' ? msg.content.evalue : ''
        const traceback = Array.isArray(msg.content.traceback)
          ? msg.content.traceback.map((line) => String(line ?? ''))
          : [`${ename}: ${evalue}`]
        run.emittedErrorOutput = true
        this.callbacks.onOutput(run.runId, {
          output_type: 'error',
          ename,
          evalue,
          traceback
        })
      }

      if (run.iopubIdle) {
        this.finishActiveRun(run.replyStatus, run.replyExecutionCount)
      } else {
        // Safety net in case a kernel sends execute_reply without an explicit iopub idle transition.
        run.idleGraceTimer = setTimeout(() => {
          if (this.activeRun === run) {
            this.finishActiveRun(run.replyStatus, run.replyExecutionCount)
          }
        }, IOPUB_IDLE_GRACE_MS)
      }
    }
  }

  private handleIopubFrames(frames: Uint8Array[]): void {
    let msg: JupyterMessage | null
    try {
      msg = decodeJupyterMessage(frames, this.key)
    } catch (err) {
      this.callbacks.onLog?.(
        `Ignored invalid iopub frame: ${err instanceof Error ? err.message : String(err)}`
      )
      return
    }
    if (!msg) return

    const run = this.activeRun
    const msgType = msg.header.msg_type

    // Match outputs to the active run by parent msg_id (or current run if kernel omitted parent_header).
    const matchesActive =
      run !== null &&
      (!msg.parent_header.msg_id || msg.parent_header.msg_id === run.msgId)

    if (msgType === 'status') {
      const execState = String(msg.content.execution_state ?? '')
      if (execState === 'idle' && matchesActive && run) {
        run.iopubIdle = true
        if (run.replyReceived) {
          this.finishActiveRun(run.replyStatus, run.replyExecutionCount)
        }
      }
      return
    }

    if (!matchesActive || !run) {
      return
    }

    if (msgType === 'clear_output') {
      this.callbacks.onClearOutput(run.runId, Boolean(msg.content.wait))
      return
    }

    if (msgType === 'stream') {
      const name = msg.content.name === 'stderr' ? 'stderr' : 'stdout'
      const text = typeof msg.content.text === 'string' ? msg.content.text : ''
      if (text.length > 0) {
        this.callbacks.onOutput(run.runId, {
          output_type: 'stream',
          name,
          text: splitLines(text)
        })
      }
      return
    }

    if (msgType === 'execute_result' || msgType === 'display_data' || msgType === 'update_display_data') {
      const outputType = msgType === 'update_display_data' ? 'display_data' : msgType
      const normalized = normalizeOutput({
        output_type: outputType,
        ...msg.content
      })
      if (normalized) {
        this.callbacks.onOutput(run.runId, normalized)
      }
      return
    }

    if (msgType === 'error') {
      run.emittedErrorOutput = true
      const normalized = normalizeOutput({
        output_type: 'error',
        ...msg.content
      })
      if (normalized) {
        this.callbacks.onOutput(run.runId, normalized)
      }
    }
  }

  private finishActiveRun(
    status: 'ok' | 'error' | 'interrupted' | 'timeout',
    executionCount: number
  ): void {
    const run = this.activeRun
    if (!run) return
    this.activeRun = null
    if (run.timeoutHandle) clearTimeout(run.timeoutHandle)
    if (run.idleGraceTimer) clearTimeout(run.idleGraceTimer)

    this.callbacks.onDone({
      runId: run.runId,
      status,
      executionCount,
      durationMs: Date.now() - run.startedAt
    })

    if (this.queue.length > 0 && !this.exited && !this.stopping) {
      this.startNextRunIfIdle()
    } else if (!this.exited && !this.stopping) {
      this.setState('idle')
    }
  }

  private handleUnexpectedExit(code: number | null, signal: string | null): void {
    const detail =
      this.stderrTail.trim() ||
      (signal
        ? `${this.displayName} kernel terminated by signal ${signal}.`
        : `${this.displayName} kernel exited unexpectedly with code ${code ?? 'unknown'}.`)

    const failedRuns = [
      ...(this.activeRun ? [this.activeRun] : []),
      ...this.queue.splice(0, this.queue.length)
    ]
    this.activeRun = null
    for (const run of failedRuns) {
      if (run.timeoutHandle) clearTimeout(run.timeoutHandle)
      if (run.idleGraceTimer) clearTimeout(run.idleGraceTimer)
      const out: NotebookOutput = {
        output_type: 'error',
        ename: 'KernelExitedError',
        evalue: detail,
        traceback: [detail]
      }
      this.callbacks.onOutput(run.runId, out)
      this.callbacks.onDone({
        runId: run.runId,
        status: 'error',
        executionCount: this._executionCount,
        durationMs: run.startedAt > 0 ? Date.now() - run.startedAt : 0
      })
    }

    this.shell.close()
    this.iopub.close()
    this.control.close()
    this.setState('error', detail)
  }

  setCwd(cwd: string): boolean {
    this._cwd = cwd
    // Standard Jupyter kernels fix cwd at process launch; caller restarts when needed.
    return false
  }

  async interrupt(): Promise<void> {
    if (this.exited) return
    if (this.spec.interruptMode === 'message') {
      // Rust (evcxr_jupyter) uses Jupyter control-channel interrupt_request instead of SIGINT.
      try {
        const { frames } = encodeJupyterMessage({
          key: this.key,
          sessionId: this.jupyterSessionId,
          msgType: 'interrupt_request',
          content: {}
        })
        this.control.sendMultipart(frames)
        return
      } catch {
        // Fallback to OS signal if control channel is unavailable.
      }
    }
    this.child.kill('SIGINT')
  }

  async shutdown(): Promise<void> {
    this.stopping = true
    if (this.activeRun) {
      if (this.activeRun.timeoutHandle) clearTimeout(this.activeRun.timeoutHandle)
      if (this.activeRun.idleGraceTimer) clearTimeout(this.activeRun.idleGraceTimer)
      this.activeRun = null
    }
    this.queue.splice(0, this.queue.length)

    if (!this.exited) {
      try {
        const { frames } = encodeJupyterMessage({
          key: this.key,
          sessionId: this.jupyterSessionId,
          msgType: 'shutdown_request',
          content: { restart: false }
        })
        this.control.sendMultipart(frames)
      } catch {
        // Socket may already be closed.
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!this.exited) {
            this.child.kill('SIGTERM')
            setTimeout(() => {
              if (!this.exited) this.child.kill('SIGKILL')
            }, 600)
          }
          resolve()
        }, SHUTDOWN_GRACE_MS)
        void this.exitPromise.then(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }

    this.shell.close()
    this.iopub.close()
    this.control.close()
    this.cleanupConnectionFile()
    this.setState('disconnected')
  }
}

export class JupyterKernelAdapter implements KernelAdapter {
  readonly engine = 'jupyter' as const

  async start(options: KernelStartOptions): Promise<KernelSession> {
    const spec = options.jupyterSpec
    if (!spec) {
      throw new Error('JupyterKernelAdapter requires options.jupyterSpec.')
    }

    const [shellPort, iopubPort, stdinPort, controlPort, hbPort] = await allocatePorts(5)
    const key = randomBytes(32).toString('hex')
    const jupyterSessionId = randomUUID()
    const conn: ConnectionInfo = {
      shell_port: shellPort,
      iopub_port: iopubPort,
      stdin_port: stdinPort,
      control_port: controlPort,
      hb_port: hbPort,
      ip: '127.0.0.1',
      key,
      transport: 'tcp',
      signature_scheme: 'hmac-sha256'
    }

    const connectionFile = path.join(os.tmpdir(), `polyglot-jupyter-${jupyterSessionId}.json`)
    writeFileSync(connectionFile, JSON.stringify(conn, null, 2), { encoding: 'utf8', mode: 0o600 })

    const args = spec.argv.slice(1).map((arg) => arg.replaceAll('{connection_file}', connectionFile))
    const env = {
      ...process.env,
      ...(spec.env ?? {}),
      PATH: buildAugmentedPath(process.env.PATH)
    }

    const child = spawn(spec.executablePath, args, {
      cwd: options.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    let childAlive = true
    let startupStderr = ''
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk: string | Uint8Array) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      startupStderr = (startupStderr + text).slice(-STDERR_TAIL_LIMIT)
    })
    child.once('close', () => {
      childAlive = false
    })

    const cleanupOnFailure = (): void => {
      try {
        if (childAlive) child.kill('SIGKILL')
      } catch {
        // ignore
      }
      try {
        unlinkSync(connectionFile)
      } catch {
        // ignore
      }
    }

    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    let iopub: ZmtpSocket | null = null
    let shell: ZmtpSocket | null = null
    let control: ZmtpSocket | null = null

    try {
      const identity = Buffer.from(jupyterSessionId, 'utf8')
      // Connect iopub first so initial kernel status & startup messages aren't missed.
      iopub = await connectWithRetry(
        { host: '127.0.0.1', port: iopubPort, socketType: 'SUB', subscribeTopic: '' },
        deadline,
        () => childAlive
      )
      shell = await connectWithRetry(
        { host: '127.0.0.1', port: shellPort, socketType: 'DEALER', identity },
        deadline,
        () => childAlive
      )
      control = await connectWithRetry(
        { host: '127.0.0.1', port: controlPort, socketType: 'DEALER', identity },
        deadline,
        () => childAlive
      )

      // Verify kernel readiness with standard `kernel_info_request` / `kernel_info_reply`.
      const kernelVersion = await new Promise<string | null>((resolve, reject) => {
        const { msgId, frames } = encodeJupyterMessage({
          key,
          sessionId: jupyterSessionId,
          msgType: 'kernel_info_request',
          content: {}
        })

        const remaining = Math.max(2000, deadline - Date.now())
        const timer = setTimeout(() => {
          unsub()
          reject(
            new Error(
              `${spec.displayName} did not reply to kernel_info_request within ${Math.round(remaining / 1000)}s.${startupStderr ? `\n${startupStderr.trim()}` : ''}`
            )
          )
        }, remaining)

        const unsub = shell!.onMessage((replyFrames) => {
          try {
            const msg = decodeJupyterMessage(replyFrames, key)
            if (msg && msg.header.msg_type === 'kernel_info_reply' && msg.parent_header.msg_id === msgId) {
              clearTimeout(timer)
              unsub()
              const langInfo = msg.content.language_info as { version?: string } | undefined
              const implVer =
                typeof msg.content.implementation_version === 'string'
                  ? msg.content.implementation_version
                  : null
              resolve(langInfo?.version || implVer || null)
            }
          } catch {
            // Ignore unrelated frames while waiting for kernel_info_reply.
          }
        })

        shell!.sendMultipart(frames)
      })

      const session = new JupyterKernelSession({
        spec,
        child,
        connectionFile,
        key,
        jupyterSessionId,
        cwd: options.cwd,
        version: kernelVersion,
        shell,
        iopub,
        control,
        callbacks: options.callbacks
      })

      child.stderr?.on('data', (chunk: string | Uint8Array) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        session.appendStderr(text)
      })

      return session
    } catch (error) {
      iopub?.close()
      shell?.close()
      control?.close()
      cleanupOnFailure()
      const stderr = startupStderr.trim()
      if (!childAlive && stderr) {
        throw new Error(`${spec.displayName} exited during startup:\n${stderr}`)
      }
      const baseMsg = error instanceof Error ? error.message : String(error)
      throw new Error(stderr && !baseMsg.includes(stderr) ? `${baseMsg}\n${stderr}` : baseMsg)
    }
  }
}
