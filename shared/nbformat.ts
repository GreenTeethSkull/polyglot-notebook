// Standard Jupyter nbformat 4 schema, parser, serializer, and cell-ID 3-way merge.
// Shared between the isolated custom editor and the trusted worker (no DOM or Node imports).

import type { JsonValue } from 'orca/host'

export type CellType = 'code' | 'markdown' | 'raw'

export type StreamOutput = {
  output_type: 'stream'
  name: 'stdout' | 'stderr'
  text: string[]
}

export type MimeBundle = Record<string, string | string[] | JsonValue>

export type ExecuteResultOutput = {
  output_type: 'execute_result'
  execution_count: number | null
  data: MimeBundle
  metadata: Record<string, JsonValue>
}

export type DisplayDataOutput = {
  output_type: 'display_data'
  data: MimeBundle
  metadata: Record<string, JsonValue>
}

export type ErrorOutput = {
  output_type: 'error'
  ename: string
  evalue: string
  traceback: string[]
}

export type NotebookOutput =
  | StreamOutput
  | ExecuteResultOutput
  | DisplayDataOutput
  | ErrorOutput

export type NotebookCell = {
  id: string
  cell_type: CellType
  source: string
  metadata: Record<string, JsonValue>
  execution_count: number | null
  outputs: NotebookOutput[]
  /** Unknown fields preserved verbatim on round-trip serialization (e.g. attachments). */
  extra?: Record<string, JsonValue>
}

export type KernelSpecMetadata = {
  name?: string
  display_name?: string
  language?: string
  [key: string]: JsonValue | undefined
}

export type NotebookMetadata = {
  kernelspec?: KernelSpecMetadata
  language_info?: Record<string, JsonValue>
  [key: string]: unknown
}

export type NotebookDocument = {
  nbformat: number
  nbformat_minor: number
  metadata: NotebookMetadata
  cells: NotebookCell[]
  /** Original JSON indentation detected from disk (defaults to 1 space like Jupyter, or 2). */
  indent: number
  /** True when the raw file could not be parsed as valid JSON/nbformat. */
  parseError?: string
  /** Raw original text preserved if parseError is set so we never destroy corrupt files. */
  rawText?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Joins nbformat string | string[] lines into a single string. */
export function joinSource(source: unknown): string {
  if (typeof source === 'string') {
    return source
  }
  if (Array.isArray(source)) {
    return source.map((part) => (typeof part === 'string' ? part : String(part ?? ''))).join('')
  }
  return ''
}

/** Splits a string into nbformat's canonical line array (preserving trailing newlines per line). */
export function splitLines(text: string): string[] {
  if (text.length === 0) {
    return []
  }
  const result: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      result.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) {
    result.push(text.slice(start))
  }
  return result
}

let cellCounter = 0

/** Generates an nbformat-4.5 compliant cell id (1..64 alphanumeric, '-' or '_'). */
export function generateCellId(): string {
  cellCounter += 1
  const rand = Math.random().toString(36).slice(2, 10)
  return `cell-${Date.now().toString(36)}-${cellCounter.toString(36)}-${rand}`
}

/** Normalizes any raw output object into a safe NotebookOutput shape. */
export function normalizeOutput(raw: unknown): NotebookOutput | null {
  if (!isRecord(raw) || typeof raw.output_type !== 'string') {
    return null
  }
  if (raw.output_type === 'stream') {
    const name = raw.name === 'stderr' ? 'stderr' : 'stdout'
    const text = Array.isArray(raw.text)
      ? raw.text.map((line) => String(line ?? ''))
      : typeof raw.text === 'string'
        ? splitLines(raw.text)
        : []
    return { output_type: 'stream', name, text }
  }
  if (raw.output_type === 'execute_result') {
    return {
      output_type: 'execute_result',
      execution_count: typeof raw.execution_count === 'number' ? raw.execution_count : null,
      data: isRecord(raw.data) ? (raw.data as MimeBundle) : {},
      metadata: isRecord(raw.metadata) ? (raw.metadata as Record<string, JsonValue>) : {}
    }
  }
  if (raw.output_type === 'display_data') {
    return {
      output_type: 'display_data',
      data: isRecord(raw.data) ? (raw.data as MimeBundle) : {},
      metadata: isRecord(raw.metadata) ? (raw.metadata as Record<string, JsonValue>) : {}
    }
  }
  if (raw.output_type === 'error') {
    return {
      output_type: 'error',
      ename: typeof raw.ename === 'string' ? raw.ename : 'Error',
      evalue: typeof raw.evalue === 'string' ? raw.evalue : '',
      traceback: Array.isArray(raw.traceback) ? raw.traceback.map((line) => String(line ?? '')) : []
    }
  }
  return null
}

function detectIndent(text: string): number {
  const match = /\n( +)"/.exec(text)
  if (match && match[1]) {
    return Math.min(4, Math.max(1, match[1].length))
  }
  return 2
}

/** Creates an empty Bun-configured nbformat 4.5 notebook. */
export function createEmptyNotebook(): NotebookDocument {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: 'Bun (JS/TS)',
        language: 'typescript',
        name: 'bun'
      },
      language_info: {
        name: 'typescript',
        file_extension: '.ts',
        mimetype: 'text/typescript'
      }
    },
    cells: [
      {
        id: generateCellId(),
        cell_type: 'code',
        source: '',
        metadata: {},
        execution_count: null,
        outputs: []
      }
    ],
    indent: 2
  }
}

/** Decodes raw `.ipynb` text into a structured NotebookDocument. */
export function parseNotebook(text: string): NotebookDocument {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return createEmptyNotebook()
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) {
      return {
        ...createEmptyNotebook(),
        cells: [],
        parseError: 'Notebook root must be a JSON object.',
        rawText: text
      }
    }
    const rawCells = Array.isArray(parsed.cells) ? parsed.cells : []
    const seenIds = new Set<string>()
    const cells: NotebookCell[] = rawCells.map((rawCell, index) => {
      const obj = isRecord(rawCell) ? rawCell : {}
      const rawType = obj.cell_type
      const cell_type: CellType =
        rawType === 'markdown' || rawType === 'raw' || rawType === 'code' ? rawType : 'code'
      let id = typeof obj.id === 'string' && obj.id.length > 0 ? obj.id : `legacy-cell-${index}`
      while (seenIds.has(id)) {
        id = `${id}-${index}`
      }
      seenIds.add(id)

      const outputs =
        cell_type === 'code' && Array.isArray(obj.outputs)
          ? obj.outputs.map(normalizeOutput).filter((o): o is NotebookOutput => o !== null)
          : []

      const extra: Record<string, JsonValue> = {}
      for (const [k, v] of Object.entries(obj)) {
        if (
          k !== 'id' &&
          k !== 'cell_type' &&
          k !== 'source' &&
          k !== 'metadata' &&
          k !== 'execution_count' &&
          k !== 'outputs'
        ) {
          extra[k] = v as JsonValue
        }
      }

      return {
        id,
        cell_type,
        source: joinSource(obj.source),
        metadata: isRecord(obj.metadata) ? (obj.metadata as Record<string, JsonValue>) : {},
        execution_count:
          cell_type === 'code' && typeof obj.execution_count === 'number'
            ? obj.execution_count
            : null,
        outputs,
        ...(Object.keys(extra).length > 0 ? { extra } : {})
      }
    })

    return {
      nbformat: typeof parsed.nbformat === 'number' ? parsed.nbformat : 4,
      nbformat_minor: typeof parsed.nbformat_minor === 'number' ? parsed.nbformat_minor : 5,
      metadata: isRecord(parsed.metadata) ? (parsed.metadata as NotebookMetadata) : {},
      cells,
      indent: detectIndent(text)
    }
  } catch (error) {
    return {
      ...createEmptyNotebook(),
      cells: [],
      parseError: error instanceof Error ? error.message : String(error),
      rawText: text
    }
  }
}

/** Serializes a NotebookDocument back to clean, standard nbformat JSON. */
export function serializeNotebook(doc: NotebookDocument): string {
  if (doc.parseError && typeof doc.rawText === 'string') {
    return doc.rawText
  }
  const serializedCells = doc.cells.map((cell) => {
    const base: Record<string, unknown> = {
      cell_type: cell.cell_type,
      ...(cell.cell_type === 'code' ? { execution_count: cell.execution_count } : {}),
      id: cell.id,
      metadata: cell.metadata,
      ...(cell.cell_type === 'code' ? { outputs: cell.outputs } : {}),
      source: splitLines(cell.source),
      ...(cell.extra ?? {})
    }
    return base
  })

  const payload = {
    cells: serializedCells,
    metadata: doc.metadata,
    nbformat: doc.nbformat,
    nbformat_minor: Math.max(doc.nbformat_minor, 5)
  }

  return `${JSON.stringify(payload, null, doc.indent)}\n`
}

/** Appends a stream chunk coalescing adjacent stdout/stderr chunks like Jupyter frontends do. */
export function appendStreamOutput(
  outputs: readonly NotebookOutput[],
  name: 'stdout' | 'stderr',
  text: string
): NotebookOutput[] {
  if (text.length === 0) {
    return [...outputs]
  }
  const next = [...outputs]
  const last = next[next.length - 1]
  if (last && last.output_type === 'stream' && last.name === name) {
    const mergedText = joinSource(last.text) + text
    next[next.length - 1] = {
      output_type: 'stream',
      name,
      text: splitLines(mergedText)
    }
    return next
  }
  next.push({
    output_type: 'stream',
    name,
    text: splitLines(text)
  })
  return next
}

function cellFingerprint(cell: NotebookCell): string {
  return JSON.stringify({
    cell_type: cell.cell_type,
    source: cell.source,
    metadata: cell.metadata,
    execution_count: cell.execution_count,
    outputs: cell.outputs,
    extra: cell.extra ?? null
  })
}

/**
 * 3-way merge of two concurrent notebook edits (e.g., user running/editing cells while an Orca
 * agent updates another cell on disk). Merges by cell id rather than array position.
 */
export function mergeNotebooks(
  base: NotebookDocument,
  outside: NotebookDocument,
  mine: NotebookDocument
): NotebookDocument {
  if (outside.parseError || mine.parseError) {
    return mine.parseError ? outside : mine
  }

  const baseById = new Map(base.cells.map((c) => [c.id, c]))
  const outsideById = new Map(outside.cells.map((c) => [c.id, c]))
  const mineById = new Map(mine.cells.map((c) => [c.id, c]))

  const deletedByOutside = new Set<string>()
  for (const id of baseById.keys()) {
    if (!outsideById.has(id)) {
      deletedByOutside.add(id)
    }
  }
  const deletedByMine = new Set<string>()
  for (const id of baseById.keys()) {
    if (!mineById.has(id)) {
      deletedByMine.add(id)
    }
  }

  const mergedCells: NotebookCell[] = []
  const placed = new Set<string>()

  // Walk outside's order first so external insertions land in their intended position,
  // while keeping local edits to cells that outside did not modify.
  for (const outsideCell of outside.cells) {
    const id = outsideCell.id
    if (deletedByMine.has(id)) {
      const baseCell = baseById.get(id)
      // If outside edited a cell I deleted, keep outside's edit rather than silently losing it.
      if (baseCell && cellFingerprint(baseCell) !== cellFingerprint(outsideCell)) {
        mergedCells.push(outsideCell)
        placed.add(id)
      }
      continue
    }
    const mineCell = mineById.get(id)
    const baseCell = baseById.get(id)
    if (!mineCell) {
      mergedCells.push(outsideCell)
      placed.add(id)
      continue
    }
    const outsideChanged = !baseCell || cellFingerprint(baseCell) !== cellFingerprint(outsideCell)
    const mineChanged = !baseCell || cellFingerprint(baseCell) !== cellFingerprint(mineCell)
    if (mineChanged && !outsideChanged) {
      mergedCells.push(mineCell)
    } else if (outsideChanged && !mineChanged) {
      mergedCells.push(outsideCell)
    } else if (mineChanged && outsideChanged) {
      // Both touched the same cell: prefer mine's source/outputs so active edits aren't lost.
      mergedCells.push(mineCell)
    } else {
      mergedCells.push(mineCell)
    }
    placed.add(id)
  }

  // Re-insert cells added locally (or locally modified cells deleted outside) near their neighbor.
  for (let i = 0; i < mine.cells.length; i++) {
    const mineCell = mine.cells[i]
    if (placed.has(mineCell.id)) {
      continue
    }
    if (deletedByOutside.has(mineCell.id)) {
      const baseCell = baseById.get(mineCell.id)
      if (!baseCell || cellFingerprint(baseCell) === cellFingerprint(mineCell)) {
        continue
      }
    }
    // Insert right after the previous already-placed cell in mine's list, or at the start.
    let insertAt = 0
    for (let j = i - 1; j >= 0; j--) {
      const prevIdx = mergedCells.findIndex((c) => c.id === mine.cells[j].id)
      if (prevIdx !== -1) {
        insertAt = prevIdx + 1
        break
      }
    }
    mergedCells.splice(insertAt, 0, mineCell)
    placed.add(mineCell.id)
  }

  const baseMeta = JSON.stringify(base.metadata)
  const mineMeta = JSON.stringify(mine.metadata)
  const metadata = mineMeta !== baseMeta ? mine.metadata : outside.metadata

  return {
    nbformat: mine.nbformat,
    nbformat_minor: Math.max(mine.nbformat_minor, outside.nbformat_minor),
    metadata,
    cells: mergedCells,
    indent: outside.indent
  }
}

/** Infers the display language for syntax highlighting from notebook metadata. */
export function inferNotebookLanguage(doc: NotebookDocument): string {
  const raw =
    doc.metadata.kernelspec?.language ??
    (typeof doc.metadata.language_info?.name === 'string' ? doc.metadata.language_info.name : null) ??
    doc.metadata.kernelspec?.name ??
    'typescript'
  const lower = String(raw).toLowerCase()
  if (lower === 'ts' || lower === 'tslab' || lower === 'bun' || lower === 'deno') {
    return 'typescript'
  }
  if (lower === 'js' || lower === 'jslab' || lower === 'node') {
    return 'javascript'
  }
  if (lower === 'rs' || lower === 'evcxr') {
    return 'rust'
  }
  if (lower === 'ir') {
    return 'r'
  }
  return lower
}
