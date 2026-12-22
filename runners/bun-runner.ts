// Persistent Bun notebook kernel process spawned by the Polyglot Notebook worker.
// Protocol:
//   stdin  -> NDJSON commands: { op: "execute", runId, code } | { op: "chdir", cwd } | { op: "shutdown" }
//   fd 3   -> NDJSON frames:   { type: "ready" | "stream" | "display_data" | "execute_result" | "clear_output" | "error" | "done", ... }
//   stdout/stderr -> fallback OS streams for native/child-process output (never corrupts fd 3).

import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { maybeWrapStandaloneObjectLiteral, transformCellCode } from './bun-transform.ts'

type BunTranspilerInstance = {
  transformSync(code: string, loader?: 'js' | 'jsx' | 'ts' | 'tsx'): string
}

type BunRuntimeGlobal = {
  version: string
  Transpiler: new (options?: {
    loader?: 'js' | 'jsx' | 'ts' | 'tsx'
    deadCodeElimination?: boolean
    minifyWhitespace?: boolean
  }) => BunTranspilerInstance
  resolveSync?: (specifier: string, parent: string) => string
}

function getBunRuntime(): BunRuntimeGlobal {
  const b = (globalThis as Record<string, unknown>).Bun as BunRuntimeGlobal | undefined
  if (!b || typeof b.Transpiler !== 'function') {
    throw new Error('bun-runner.ts must be executed with the Bun runtime.')
  }
  return b
}

const bunRuntime = getBunRuntime()
const transpiler = new bunRuntime.Transpiler({
  loader: 'ts',
  deadCodeElimination: false,
  minifyWhitespace: false
})

// Dedicated protocol file descriptor (fd 3 when spawned with stdio[3] = 'pipe', else stdout fd 1).
const protocolFd = Number.parseInt(process.env.POLYGLOT_PROTOCOL_FD ?? '3', 10)
const activeFd = Number.isFinite(protocolFd) ? protocolFd : 1

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === 'bigint') {
      return `${val.toString()}n`
    }
    if (typeof val === 'object' && val !== null) {
      if (seen.has(val)) return '[Circular]'
      seen.add(val)
    }
    return val
  })
}

function sendFrame(frame: Record<string, unknown>): void {
  let payload: string
  try {
    payload = `${safeJsonStringify(frame)}\n`
  } catch {
    payload = `${JSON.stringify({
      type: 'error',
      runId: frame.runId ?? activeRunId,
      ename: 'SerializationError',
      evalue: 'Could not serialize kernel output frame.',
      traceback: ['SerializationError: Could not serialize kernel output frame.']
    })}\n`
  }
  const bytes = Buffer.from(payload, 'utf8')
  let offset = 0
  let retries = 0
  while (offset < bytes.length) {
    try {
      const written = fs.writeSync(activeFd, offset === 0 ? bytes : bytes.subarray(offset))
      if (written <= 0) break
      offset += written
    } catch (err) {
      const code = (err as { code?: string } | null)?.code
      if (code === 'EAGAIN' && retries < 200) {
        retries += 1
        continue
      }
      // Parent closed the protocol pipe during shutdown.
      break
    }
  }
}

let executionCount = 0
let activeRunId: string | null = null
let activeCancelReject: ((err: Error) => void) | null = null
let currentCwd = process.cwd()

// Intercept console & process.stdout/stderr writes during cell execution so stream output
// arrives strictly ordered over the protocol channel before the `done` frame.
const origStdoutWrite = process.stdout.write.bind(process.stdout)
const origStderrWrite = process.stderr.write.bind(process.stderr)

const textDecoder = new TextDecoder()

function emitStream(name: 'stdout' | 'stderr', chunk: unknown): void {
  const text =
    typeof chunk === 'string'
      ? chunk
      : chunk instanceof Uint8Array
        ? textDecoder.decode(chunk)
        : String(chunk ?? '')
  if (text.length === 0) {
    return
  }
  if (activeRunId !== null) {
    sendFrame({ type: 'stream', runId: activeRunId, name, text })
  } else if (name === 'stdout') {
    origStdoutWrite(text)
  } else {
    origStderrWrite(text)
  }
}

;(process.stdout as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (
  chunk: unknown,
  ...rest: unknown[]
): boolean => {
  emitStream('stdout', chunk)
  const cb = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined
  if (cb) cb()
  return true
}

;(process.stderr as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (
  chunk: unknown,
  ...rest: unknown[]
): boolean => {
  emitStream('stderr', chunk)
  const cb = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined
  if (cb) cb()
  return true
}

function formatConsoleArgs(args: unknown[]): string {
  return args
    .map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 4, colors: true })))
    .join(' ')
}

console.log = (...args: unknown[]) => emitStream('stdout', `${formatConsoleArgs(args)}\n`)
console.info = (...args: unknown[]) => emitStream('stdout', `${formatConsoleArgs(args)}\n`)
console.debug = (...args: unknown[]) => emitStream('stdout', `${formatConsoleArgs(args)}\n`)
console.warn = (...args: unknown[]) => emitStream('stderr', `${formatConsoleArgs(args)}\n`)
console.error = (...args: unknown[]) => emitStream('stderr', `${formatConsoleArgs(args)}\n`)
console.dir = (obj: unknown) =>
  emitStream('stdout', `${inspect(obj, { depth: 6, colors: true })}\n`)

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderHtmlTable(rows: unknown[]): string {
  if (rows.length === 0) {
    return '<p><em>(empty table)</em></p>'
  }
  const objects = rows.map((row) =>
    typeof row === 'object' && row !== null && !Array.isArray(row)
      ? (row as Record<string, unknown>)
      : { value: row }
  )
  const columns = Array.from(new Set(objects.flatMap((obj) => Object.keys(obj))))
  const header = columns.map((col) => `<th>${escapeHtml(col)}</th>`).join('')
  const body = objects
    .map((obj) => {
      const cells = columns
        .map((col) => {
          const val = obj[col]
          const str =
            val === undefined
              ? ''
              : typeof val === 'object' && val !== null
                ? JSON.stringify(val)
                : String(val)
          return `<td>${escapeHtml(str)}</td>`
        })
        .join('')
      return `<tr>${cells}</tr>`
    })
    .join('')
  return `<table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`
}

// Rich Jupyter display helper exposed globally as `display` inside every notebook cell.
const displayHelper = {
  html(html: string): void {
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: { 'text/html': String(html), 'text/plain': '[HTML output]' },
      metadata: {}
    })
  },
  markdown(md: string): void {
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: { 'text/markdown': String(md), 'text/plain': String(md) },
      metadata: {}
    })
  },
  svg(svg: string): void {
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: { 'image/svg+xml': String(svg), 'text/plain': '[SVG output]' },
      metadata: {}
    })
  },
  json(value: unknown): void {
    let serialized: unknown = value
    try {
      serialized = JSON.parse(JSON.stringify(value))
    } catch {
      serialized = String(value)
    }
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: {
        'application/json': serialized,
        'text/plain': inspect(value, { depth: 6, colors: false })
      },
      metadata: {}
    })
  },
  table(rows: unknown[]): void {
    const arr = Array.isArray(rows) ? rows : [rows]
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: {
        'text/html': renderHtmlTable(arr),
        'text/plain': inspect(arr, { depth: 4, colors: false })
      },
      metadata: {}
    })
  },
  image(data: string | Uint8Array, mimeType: 'image/png' | 'image/jpeg' | 'image/webp' = 'image/png'): void {
    const base64 =
      typeof data === 'string'
        ? data.replace(/^data:[^;]+;base64,/, '')
        : Buffer.from(data).toString('base64')
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: { [mimeType]: base64, 'text/plain': `[${mimeType}]` },
      metadata: {}
    })
  },
  text(text: string): void {
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: { 'text/plain': String(text) },
      metadata: {}
    })
  },
  raw(mimeBundle: Record<string, unknown>, metadata: Record<string, unknown> = {}): void {
    sendFrame({
      type: 'display_data',
      runId: activeRunId,
      data: mimeBundle,
      metadata
    })
  },
  clear(wait = false): void {
    sendFrame({ type: 'clear_output', runId: activeRunId, wait: Boolean(wait) })
  }
}

;(globalThis as Record<string, unknown>).display = displayHelper

console.table = (data: unknown) => {
  if (Array.isArray(data)) {
    displayHelper.table(data)
  } else if (typeof data === 'object' && data !== null) {
    const rows = Object.entries(data as Record<string, unknown>).map(([key, val]) =>
      typeof val === 'object' && val !== null && !Array.isArray(val)
        ? { '(index)': key, ...(val as Record<string, unknown>) }
        : { '(index)': key, value: val }
    )
    displayHelper.table(rows)
  } else {
    emitStream('stdout', `${inspect(data, { colors: true })}\n`)
  }
}

/** Resolves relative & bare imports starting from the notebook's active working directory. */
async function workspaceImport(specifier: string): Promise<unknown> {
  if (
    specifier.startsWith('node:') ||
    specifier.startsWith('bun:') ||
    specifier === 'bun' ||
    specifier.startsWith('http://') ||
    specifier.startsWith('https://') ||
    specifier.startsWith('file://')
  ) {
    return import(specifier)
  }

  // Try Bun.resolveSync from currentCwd so workspace `node_modules` and `./local.ts` both resolve.
  if (typeof bunRuntime.resolveSync === 'function') {
    try {
      const resolved = bunRuntime.resolveSync(specifier, currentCwd)
      return import(pathToFileURL(resolved).href)
    } catch {
      // Fall through to direct path / default import
    }
  }

  if (specifier.startsWith('./') || specifier.startsWith('../') || path.isAbsolute(specifier)) {
    const abs = path.resolve(currentCwd, specifier)
    return import(pathToFileURL(abs).href)
  }

  return import(specifier)
}

const JUPYTER_DISPLAY_SYMBOL = Symbol.for('Jupyter.display')

async function buildResultMimeBundle(value: unknown): Promise<Record<string, unknown>> {
  if (typeof value === 'object' && value !== null) {
    const displayFn = (value as Record<symbol, unknown>)[JUPYTER_DISPLAY_SYMBOL]
    if (typeof displayFn === 'function') {
      const customBundle = await (displayFn as () => unknown).call(value)
      if (typeof customBundle === 'object' && customBundle !== null) {
        return {
          'text/plain': inspect(value, { depth: 4, colors: false }),
          ...(customBundle as Record<string, unknown>)
        }
      }
    }
  }
  return {
    'text/plain':
      typeof value === 'string'
        ? JSON.stringify(value)
        : inspect(value, { depth: 6, colors: true, maxArrayLength: 100 })
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (__import__: typeof workspaceImport, display: typeof displayHelper) => Promise<unknown>

function transpileCell(rawCode: string): string {
  try {
    return transpiler.transformSync(rawCode, 'ts')
  } catch (firstErr) {
    // Retry standalone object literals like `{ a: 1, b: 2 }` wrapped in parens (REPL ergonomics).
    const wrapped = maybeWrapStandaloneObjectLiteral(rawCode)
    if (wrapped !== rawCode) {
      try {
        return transpiler.transformSync(wrapped, 'ts')
      } catch {
        throw firstErr
      }
    }
    throw firstErr
  }
}

async function executeCell(runId: string, code: string): Promise<void> {
  executionCount += 1
  const count = executionCount
  activeRunId = runId
  const startedAt = Date.now()

  try {
    const js = transpileCell(code)
    const { body } = transformCellCode(js)
    const fn = new AsyncFunction('__import__', 'display', body)

    const interrupted = new Promise<never>((_resolve, reject) => {
      activeCancelReject = reject
    })

    const value = await Promise.race([fn(workspaceImport, displayHelper), interrupted])

    if (value !== undefined) {
      const data = await buildResultMimeBundle(value)
      sendFrame({
        type: 'execute_result',
        runId,
        execution_count: count,
        data,
        metadata: {}
      })
    }

    sendFrame({
      type: 'done',
      runId,
      status: 'ok',
      execution_count: count,
      durationMs: Date.now() - startedAt
    })
  } catch (error) {
    const isInterrupt =
      error instanceof Error && error.name === 'KernelInterruptError'
    const ename = error instanceof Error ? error.name : 'Error'
    const evalue = error instanceof Error ? error.message : String(error)
    const stackLines =
      error instanceof Error && typeof error.stack === 'string'
        ? error.stack.split('\n')
        : [`${ename}: ${evalue}`]

    sendFrame({
      type: 'error',
      runId,
      ename,
      evalue,
      traceback: stackLines
    })
    sendFrame({
      type: 'done',
      runId,
      status: isInterrupt ? 'interrupted' : 'error',
      execution_count: count,
      durationMs: Date.now() - startedAt
    })
  } finally {
    activeCancelReject = null
    activeRunId = null
  }
}

// Handle SIGINT gracefully for interrupting pending async work without killing the session.
process.on('SIGINT', () => {
  if (activeCancelReject) {
    const err = new Error('Execution interrupted by user')
    err.name = 'KernelInterruptError'
    activeCancelReject(err)
  }
})

// Serial execution queue so queued Run-All cells execute in strict order.
type Command =
  | { op: 'execute'; runId: string; code: string }
  | { op: 'chdir'; cwd: string }
  | { op: 'shutdown' }

const queue: Command[] = []
let processing = false

async function drainQueue(): Promise<void> {
  if (processing) return
  processing = true
  try {
    while (queue.length > 0) {
      const cmd = queue.shift()!
      if (cmd.op === 'shutdown') {
        process.exit(0)
      } else if (cmd.op === 'chdir') {
        try {
          process.chdir(cmd.cwd)
          currentCwd = process.cwd()
        } catch {
          // Keep previous cwd if directory disappeared.
        }
      } else if (cmd.op === 'execute') {
        await executeCell(cmd.runId, cmd.code)
      }
    }
  } finally {
    processing = false
  }
}

let stdinBuffer = ''
process.stdin.setEncoding?.('utf8')
process.stdin.on('data', (chunk: string | Uint8Array) => {
  stdinBuffer += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
  let newlineIdx = stdinBuffer.indexOf('\n')
  while (newlineIdx !== -1) {
    const line = stdinBuffer.slice(0, newlineIdx).trim()
    stdinBuffer = stdinBuffer.slice(newlineIdx + 1)
    if (line.length > 0) {
      try {
        const parsed = JSON.parse(line) as Command
        queue.push(parsed)
        void drainQueue()
      } catch {
        // Ignore malformed control frames.
      }
    }
    newlineIdx = stdinBuffer.indexOf('\n')
  }
})

process.stdin.on('end', () => {
  process.exit(0)
})

sendFrame({
  type: 'ready',
  bunVersion: bunRuntime.version,
  cwd: currentCwd,
  pid: process.pid
})
