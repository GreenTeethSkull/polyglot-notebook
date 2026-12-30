// Discovers available notebook runtimes on the local machine:
//   - Built-in Bun runner (zero Node/Python dependency)
//   - Standard Jupyter kernelspecs (Rust evcxr_jupyter, R IRkernel, Node.js jslab/tslab, Python, etc.)
// Enforces user policy: Deno is excluded; JS/TS notebooks use ONLY Bun or Node.js kernels.

import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { RuntimeDescriptor } from '../shared/protocol.ts'
import type { JupyterKernelSpec } from './kernel-adapter.ts'

const PROBE_TIMEOUT_MS = 5000

const JS_TS_LANGUAGES = new Set(['javascript', 'typescript', 'js', 'ts', 'node', 'nodejs'])
const ALLOWED_NODE_JS_KERNELS = new Set([
  'jslab',
  'tslab',
  'javascript',
  'typescript',
  'ijavascript',
  'node',
  'nodejs'
])

function isExecutableFile(candidate: string): boolean {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      return false
    }
    if (process.platform !== 'win32') {
      accessSync(candidate, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

/** Builds an augmented PATH including common user-local toolchains (Homebrew, Bun, Cargo, R). */
export function buildAugmentedPath(basePath: string | undefined): string {
  const home = os.homedir()
  const extraDirs =
    process.platform === 'win32'
      ? [path.join(home, '.bun', 'bin'), path.join(home, '.cargo', 'bin')]
      : [
          path.join(home, '.bun', 'bin'),
          path.join(home, '.cargo', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          path.join(home, '.local', 'bin')
        ]
  const currentParts = (basePath ?? '').split(path.delimiter).filter(Boolean)
  const seen = new Set(currentParts)
  for (const dir of extraDirs) {
    if (!seen.has(dir)) {
      currentParts.push(dir)
      seen.add(dir)
    }
  }
  return currentParts.join(path.delimiter)
}

/** Resolves a command name or absolute path against augmented PATH. */
export function resolveExecutable(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (path.isAbsolute(trimmed) || trimmed.includes(path.sep) || trimmed.includes('/')) {
    return isExecutableFile(trimmed) ? trimmed : null
  }

  const dirs = buildAugmentedPath(process.env.PATH).split(path.delimiter).filter(Boolean)
  const candidates =
    process.platform === 'win32' && !trimmed.toLowerCase().endsWith('.exe')
      ? [trimmed, `${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`]
      : [trimmed]

  const visited = new Set<string>()
  for (const dir of dirs) {
    if (visited.has(dir)) continue
    visited.add(dir)
    for (const name of candidates) {
      const full = path.join(dir, name)
      if (isExecutableFile(full)) {
        return full
      }
    }
  }
  return null
}

/** Finds the best candidate path to the `bun` binary without requiring Node.js or shell init. */
export function findBunExecutable(configuredPath?: string): string | null {
  const trimmed = configuredPath?.trim()
  if (trimmed && isExecutableFile(trimmed)) {
    return trimmed
  }
  return resolveExecutable(process.platform === 'win32' ? 'bun.exe' : 'bun')
}

/** Probes `<bun> --version` with a strict timeout. */
export function probeBunVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      executablePath,
      ['--version'],
      {
        timeout: PROBE_TIMEOUT_MS,
        encoding: 'utf8',
        env: { ...process.env, PATH: buildAugmentedPath(process.env.PATH) }
      },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const version = stdout.trim().split(/\r?\n/)[0]?.trim()
        resolve(version || null)
      }
    )
  })
}

/** Standard Jupyter kernelspec search directories in Jupyter precedence order (user first). */
export function getJupyterKernelDirs(): string[] {
  const home = os.homedir()
  const dirs: string[] = []

  if (process.env.JUPYTER_PATH) {
    for (const entry of process.env.JUPYTER_PATH.split(path.delimiter).filter(Boolean)) {
      dirs.push(path.join(entry, 'kernels'))
    }
  }

  if (process.platform === 'darwin') {
    dirs.push(
      path.join(home, 'Library', 'Jupyter', 'kernels'),
      path.join(home, '.local', 'share', 'jupyter', 'kernels'),
      '/opt/homebrew/share/jupyter/kernels',
      '/usr/local/share/jupyter/kernels',
      '/Library/Jupyter/kernels',
      '/usr/share/jupyter/kernels'
    )
  } else if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      dirs.push(path.join(process.env.APPDATA, 'jupyter', 'kernels'))
    }
    if (process.env.PROGRAMDATA) {
      dirs.push(path.join(process.env.PROGRAMDATA, 'jupyter', 'kernels'))
    }
  } else {
    dirs.push(
      path.join(home, '.local', 'share', 'jupyter', 'kernels'),
      '/usr/local/share/jupyter/kernels',
      '/usr/share/jupyter/kernels'
    )
  }

  return [...new Set(dirs)]
}

/** Returns true if a kernelspec belongs to Deno (explicitly excluded by user policy). */
export function isDenoKernelSpec(
  kernelName: string,
  spec: { display_name?: string; argv?: string[] }
): boolean {
  const lowerName = kernelName.toLowerCase()
  const lowerDisplay = (spec.display_name ?? '').toLowerCase()
  const exeBase = path.basename(spec.argv?.[0] ?? '').toLowerCase()
  return (
    lowerName === 'deno' ||
    lowerName.startsWith('deno-') ||
    lowerName.startsWith('deno_') ||
    lowerDisplay.includes('deno') ||
    exeBase === 'deno' ||
    exeBase === 'deno.exe'
  )
}

/** Enforces JS/TS policy: only Node.js kernels (tslab/jslab/ijavascript/node) besides built-in Bun. */
function isAllowedJupyterKernel(
  kernelName: string,
  spec: { display_name?: string; language?: string; argv?: string[] }
): boolean {
  if (isDenoKernelSpec(kernelName, spec)) {
    return false
  }
  const lang = (spec.language ?? '').toLowerCase()
  if (JS_TS_LANGUAGES.has(lang)) {
    const lowerName = kernelName.toLowerCase()
    const exeBase = path.basename(spec.argv?.[0] ?? '').toLowerCase()
    return (
      ALLOWED_NODE_JS_KERNELS.has(lowerName) ||
      exeBase === 'tslab' ||
      exeBase === 'node' ||
      exeBase === 'ijskernel'
    )
  }
  return true
}

function formatJupyterDisplayName(
  kernelName: string,
  rawDisplayName: string,
  language: string
): string {
  const lowerName = kernelName.toLowerCase()
  const lowerLang = language.toLowerCase()
  if (JS_TS_LANGUAGES.has(lowerLang)) {
    const label = rawDisplayName || (lowerLang === 'typescript' ? 'TypeScript' : 'JavaScript')
    if (label.toLowerCase().includes('node')) {
      return label
    }
    return `${label} (Node.js · ${kernelName})`
  }
  if (lowerName === 'rust' || lowerLang === 'rust') {
    return rawDisplayName.toLowerCase().includes('evcxr')
      ? rawDisplayName
      : `${rawDisplayName || 'Rust'} (evcxr)`
  }
  return rawDisplayName || kernelName
}

function runtimeSortOrder(rt: RuntimeDescriptor): number {
  if (rt.id === 'bun') return 0
  if (JS_TS_LANGUAGES.has(rt.language.toLowerCase())) return 10
  if (rt.language.toLowerCase() === 'rust') return 20
  if (rt.language.toLowerCase() === 'r') return 30
  if (rt.language.toLowerCase() === 'python') return 40
  return 50
}

export type DiscoveryResult = {
  runtimes: RuntimeDescriptor[]
  jupyterSpecs: Map<string, JupyterKernelSpec>
}

/** Discovers Bun + all supported local Jupyter kernelspecs (excluding Deno). */
export async function discoverAllRuntimes(options?: {
  configuredBunPath?: string
  extraKernelDirs?: readonly string[]
}): Promise<DiscoveryResult> {
  const bunPath = findBunExecutable(options?.configuredBunPath)
  const bunVersion = bunPath ? await probeBunVersion(bunPath) : null

  const bunDetail =
    bunPath === null
      ? 'Bun not found. Install Bun (https://bun.sh) or set "Bun executable path" in Settings → Plugins → Polyglot Notebook.'
      : bunVersion === null
        ? `Found ${bunPath}, but running --version failed.`
        : null

  const bunRuntime: RuntimeDescriptor = {
    id: 'bun',
    engine: 'bun',
    kernelName: 'bun',
    displayName: bunVersion ? `Bun ${bunVersion} (JS/TS)` : 'Bun (JS/TS)',
    language: 'typescript',
    version: bunVersion,
    executablePath: bunPath,
    available: bunPath !== null && bunVersion !== null,
    ...(bunDetail !== null ? { detail: bunDetail } : {})
  }

  const jupyterSpecs = new Map<string, JupyterKernelSpec>()
  const discoveredByKey = new Map<string, RuntimeDescriptor>()
  const dirs = [...(options?.extraKernelDirs ?? []), ...getJupyterKernelDirs()]

  for (const baseDir of dirs) {
    if (!existsSync(baseDir)) continue
    let entries: string[]
    try {
      entries = readdirSync(baseDir)
    } catch {
      continue
    }

    for (const kernelName of entries.sort()) {
      const lowerKey = kernelName.toLowerCase()
      const existingEntry = discoveredByKey.get(lowerKey)
      // Keep the highest-precedence working kernelspec; only override an earlier broken one.
      if (existingEntry?.available) continue

      const specPath = path.join(baseDir, kernelName, 'kernel.json')
      if (!existsSync(specPath)) continue

      try {
        const raw = JSON.parse(readFileSync(specPath, 'utf8')) as {
          argv?: unknown
          display_name?: unknown
          language?: unknown
          interrupt_mode?: unknown
          env?: unknown
        }
        if (!Array.isArray(raw.argv) || raw.argv.length === 0 || typeof raw.argv[0] !== 'string') {
          continue
        }
        const argv = raw.argv.map((arg) => String(arg))
        const rawDisplay = typeof raw.display_name === 'string' ? raw.display_name : kernelName
        const language = (typeof raw.language === 'string' ? raw.language : kernelName).toLowerCase()
        const interruptMode = raw.interrupt_mode === 'message' ? 'message' : 'signal'
        const env =
          typeof raw.env === 'object' && raw.env !== null && !Array.isArray(raw.env)
            ? Object.fromEntries(
                Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
              )
            : undefined

        if (!isAllowedJupyterKernel(kernelName, { display_name: rawDisplay, language, argv })) {
          continue
        }

        const resolvedExe = resolveExecutable(argv[0])
        const runtimeId = `jupyter:${kernelName}`
        const displayName = formatJupyterDisplayName(kernelName, rawDisplay, language)
        const available = resolvedExe !== null
        if (!available && existingEntry) {
          continue
        }
        const detail = available
          ? null
          : `Executable "${argv[0]}" referenced by ${specPath} was not found.`

        discoveredByKey.set(lowerKey, {
          id: runtimeId,
          engine: 'jupyter',
          kernelName,
          displayName,
          language,
          version: null,
          executablePath: resolvedExe ?? argv[0],
          available,
          ...(detail !== null ? { detail } : {})
        })

        if (available && resolvedExe) {
          jupyterSpecs.set(runtimeId, {
            runtimeId,
            kernelName,
            displayName,
            language,
            argv: [resolvedExe, ...argv.slice(1)],
            executablePath: resolvedExe,
            interruptMode,
            ...(env ? { env } : {})
          })
        }
      } catch {
        // Ignore malformed kernelspec JSON files.
      }
    }
  }

  const jupyterRuntimes = [...discoveredByKey.values()]

  const runtimes = [bunRuntime, ...jupyterRuntimes].sort((a, b) => {
    const orderDiff = runtimeSortOrder(a) - runtimeSortOrder(b)
    return orderDiff !== 0 ? orderDiff : a.displayName.localeCompare(b.displayName)
  })

  return { runtimes, jupyterSpecs }
}

/** Picks the best default runtime for an opened notebook based on its kernelspec & language. */
export function selectRecommendedRuntime(
  runtimes: readonly RuntimeDescriptor[],
  preferredKernelName?: string,
  preferredLanguage?: string
): string {
  const available = runtimes.filter((r) => r.available)
  if (available.length === 0) {
    return runtimes[0]?.id ?? 'bun'
  }

  const normKernel =
    typeof preferredKernelName === 'string' ? preferredKernelName.trim().toLowerCase() : ''
  const normLang =
    typeof preferredLanguage === 'string' ? preferredLanguage.trim().toLowerCase() : ''

  // 1. Exact kernel name match (e.g. 'bun', 'rust', 'ir', 'tslab', 'jslab')
  if (normKernel) {
    const exact = available.find(
      (r) => r.kernelName.toLowerCase() === normKernel || r.id.toLowerCase() === normKernel
    )
    if (exact) {
      return exact.id
    }
  }

  // 2. For JS/TS notebooks, prefer Bun first (works without Node.js), then Node.js kernels.
  if (JS_TS_LANGUAGES.has(normLang) || normKernel === 'deno') {
    const bun = available.find((r) => r.id === 'bun')
    if (bun) return bun.id
    const nodeKernel = available.find((r) => JS_TS_LANGUAGES.has(r.language.toLowerCase()))
    if (nodeKernel) return nodeKernel.id
  }

  // 3. Language match (e.g. 'rust' -> evcxr_jupyter, 'r' -> IRkernel, 'python' -> python3)
  if (normLang) {
    const byLang = available.find((r) => r.language.toLowerCase() === normLang)
    if (byLang) {
      return byLang.id
    }
  }

  // 4. Default fallback: Bun if available, else first available kernel.
  return available.find((r) => r.id === 'bun')?.id ?? available[0].id
}
