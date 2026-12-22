// Pure TypeScript cell code transformer for persistent Bun notebook execution.
// Rewrites top-level imports, variable/function/class declarations to persist on globalThis
// across notebook cells, supports top-level await, and returns the final expression value.

export type TransformResult = {
  /** Async function body ready for `new AsyncFunction('__import__', 'display', body)`. */
  body: string
  /** Top-level identifiers persisted by this cell (useful for diagnostics & tests). */
  bindings: string[]
}

const STATEMENT_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'throw',
  'return',
  'debugger',
  'break',
  'continue',
  'with',
  'import',
  'export',
  'const',
  'let',
  'var',
  'class',
  'function'
])

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'of',
  'new',
  'else',
  'do'
])

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$' ||
    ch.charCodeAt(0) > 127
  )
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

/**
 * Advances past a string literal, comment, template literal (recursing into `${...}`),
 * or regex literal starting at `index`. Returns the next index after the skipped construct.
 */
function skipNonCode(
  code: string,
  index: number,
  canStartRegex: boolean
): { nextIndex: number; kind: 'string' | 'template' | 'comment' | 'regex' | 'none' } {
  const ch = code[index]
  const next = code[index + 1]

  // Line comment
  if (ch === '/' && next === '/') {
    let i = index + 2
    while (i < code.length && code[i] !== '\n') {
      i += 1
    }
    return { nextIndex: i, kind: 'comment' }
  }

  // Block comment
  if (ch === '/' && next === '*') {
    let i = index + 2
    while (i < code.length - 1 && !(code[i] === '*' && code[i + 1] === '/')) {
      i += 1
    }
    return { nextIndex: Math.min(code.length, i + 2), kind: 'comment' }
  }

  // Single or double quoted string
  if (ch === '\'' || ch === '"') {
    const quote = ch
    let i = index + 1
    while (i < code.length) {
      if (code[i] === '\\') {
        i += 2
        continue
      }
      if (code[i] === quote) {
        return { nextIndex: i + 1, kind: 'string' }
      }
      i += 1
    }
    return { nextIndex: code.length, kind: 'string' }
  }

  // Template literal with nested `${...}` expressions
  if (ch === '`') {
    let i = index + 1
    while (i < code.length) {
      if (code[i] === '\\') {
        i += 2
        continue
      }
      if (code[i] === '`') {
        return { nextIndex: i + 1, kind: 'template' }
      }
      if (code[i] === '$' && code[i + 1] === '{') {
        i += 2
        let braceDepth = 1
        let prevWord = ''
        let prevChar = '{'
        while (i < code.length && braceDepth > 0) {
          const innerRegex = isRegexAllowedAfter(prevChar, prevWord)
          const skipped = skipNonCode(code, i, innerRegex)
          if (skipped.kind !== 'none') {
            if (skipped.kind !== 'comment') {
              prevChar = skipped.kind === 'regex' ? '/' : '\''
              prevWord = ''
            }
            i = skipped.nextIndex
            continue
          }
          const c = code[i]
          if (c === '{') {
            braceDepth += 1
            prevChar = '{'
            prevWord = ''
            i += 1
          } else if (c === '}') {
            braceDepth -= 1
            prevChar = '}'
            prevWord = ''
            i += 1
          } else if (isIdentStart(c)) {
            let end = i + 1
            while (end < code.length && isIdentPart(code[end])) {
              end += 1
            }
            prevWord = code.slice(i, end)
            prevChar = 'a'
            i = end
          } else {
            if (!isWhitespace(c)) {
              prevChar = c
              prevWord = ''
            }
            i += 1
          }
        }
        continue
      }
      i += 1
    }
    return { nextIndex: code.length, kind: 'template' }
  }

  // Regex literal
  if (ch === '/' && canStartRegex) {
    let i = index + 1
    let inCharClass = false
    while (i < code.length) {
      if (code[i] === '\\') {
        i += 2
        continue
      }
      if (code[i] === '\n') {
        // Unterminated regex on line: bail out as non-regex
        return { nextIndex: index, kind: 'none' }
      }
      if (code[i] === '[') {
        inCharClass = true
      } else if (code[i] === ']') {
        inCharClass = false
      } else if (code[i] === '/' && !inCharClass) {
        i += 1
        while (i < code.length && isIdentPart(code[i])) {
          i += 1
        }
        return { nextIndex: i, kind: 'regex' }
      }
      i += 1
    }
    return { nextIndex: index, kind: 'none' }
  }

  return { nextIndex: index, kind: 'none' }
}

function isRegexAllowedAfter(prevChar: string, prevWord: string): boolean {
  if (prevWord.length > 0) {
    return REGEX_PRECEDING_KEYWORDS.has(prevWord)
  }
  if (prevChar === '') {
    return true
  }
  return '([{,;:=!?+-*%&|^~<>'.includes(prevChar)
}

/** Strips leading whitespace and comments, returning the index of the first real token. */
function skipLeadingTrivia(code: string, from = 0): number {
  let i = from
  while (i < code.length) {
    if (isWhitespace(code[i])) {
      i += 1
      continue
    }
    if (code[i] === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      i = skipNonCode(code, i, false).nextIndex
      continue
    }
    break
  }
  return i
}

/** Reads an identifier starting at `from`, or returns null. */
function readIdent(code: string, from: number): { word: string; end: number } | null {
  if (from >= code.length || !isIdentStart(code[from])) {
    return null
  }
  let end = from + 1
  while (end < code.length && isIdentPart(code[end])) {
    end += 1
  }
  return { word: code.slice(from, end), end }
}

/**
 * Splits JS code into top-level statements while respecting strings, comments, templates,
 * regexes, balanced brackets, and compound block statements (`if/else`, `try/catch/finally`, `do/while`).
 */
export function splitTopLevelStatements(code: string): string[] {
  const statements: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  let prevChar = ''
  let prevWord = ''

  const pushSlice = (end: number): void => {
    const slice = code.slice(start, end).trim()
    if (slice.length > 0 && slice !== ';') {
      statements.push(slice)
    }
    start = end
    prevChar = ''
    prevWord = ''
  }

  let i = 0
  while (i < code.length) {
    const skipped = skipNonCode(code, i, isRegexAllowedAfter(prevChar, prevWord))
    if (skipped.kind !== 'none') {
      if (skipped.kind !== 'comment') {
        prevChar = skipped.kind === 'regex' ? '/' : '\''
        prevWord = ''
      }
      i = skipped.nextIndex
      continue
    }

    const ch = code[i]
    if (ch === '(') {
      parenDepth += 1
      prevChar = ch
      prevWord = ''
      i += 1
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      prevChar = ch
      prevWord = ''
      i += 1
      continue
    }
    if (ch === '[') {
      bracketDepth += 1
      prevChar = ch
      prevWord = ''
      i += 1
      continue
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1)
      prevChar = ch
      prevWord = ''
      i += 1
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      prevChar = ch
      prevWord = ''
      i += 1
      continue
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      prevChar = ch
      prevWord = ''
      i += 1
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        // Check if this closing brace ends a block statement vs an expression that continues.
        const currentChunk = code.slice(start, i)
        const leadIdx = skipLeadingTrivia(currentChunk)
        const leadWord = readIdent(currentChunk, leadIdx)?.word ?? ''
        const isBlockStarter =
          leadWord === 'function' ||
          leadWord === 'async' ||
          leadWord === 'class' ||
          leadWord === 'if' ||
          leadWord === 'for' ||
          leadWord === 'while' ||
          leadWord === 'switch' ||
          leadWord === 'try' ||
          leadWord === 'do' ||
          leadWord === 'export'
        if (isBlockStarter) {
          const nextIdx = skipLeadingTrivia(code, i)
          const nextWord = readIdent(code, nextIdx)?.word ?? ''
          const continues =
            (leadWord === 'if' && nextWord === 'else') ||
            (leadWord === 'try' && (nextWord === 'catch' || nextWord === 'finally')) ||
            (leadWord === 'do' && nextWord === 'while')
          if (!continues) {
            if (code[nextIdx] === ';') {
              pushSlice(nextIdx + 1)
              i = nextIdx + 1
            } else {
              pushSlice(i)
            }
          }
        }
      }
      continue
    }

    if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      pushSlice(i + 1)
      i += 1
      continue
    }

    if (isIdentStart(ch)) {
      const ident = readIdent(code, i)!
      prevWord = ident.word
      prevChar = 'a'
      i = ident.end
      continue
    }

    if (!isWhitespace(ch)) {
      prevChar = ch
      prevWord = ''
    }
    i += 1
  }

  pushSlice(code.length)
  return statements
}

/** Splits a comma-separated list at depth 0 (ignoring nested parens/brackets/braces/strings). */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  let prevChar = ''
  let prevWord = ''

  let i = 0
  while (i < text.length) {
    const skipped = skipNonCode(text, i, isRegexAllowedAfter(prevChar, prevWord))
    if (skipped.kind !== 'none') {
      if (skipped.kind !== 'comment') {
        prevChar = '\''
        prevWord = ''
      }
      i = skipped.nextIndex
      continue
    }
    const ch = text[i]
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
      prevChar = ','
      prevWord = ''
      i += 1
      continue
    }
    if (isIdentStart(ch)) {
      const ident = readIdent(text, i)!
      prevWord = ident.word
      prevChar = 'a'
      i = ident.end
      continue
    }
    if (!isWhitespace(ch)) {
      prevChar = ch
      prevWord = ''
    }
    i += 1
  }
  const tail = text.slice(start).trim()
  if (tail.length > 0) {
    parts.push(tail)
  }
  return parts
}

/** Finds the index of the first top-level `=` (not `==`, `===`, `=>`, `!=`, `<=`, `>=`). */
function findTopLevelEquals(text: string): number {
  let paren = 0
  let bracket = 0
  let brace = 0
  let i = 0
  while (i < text.length) {
    const skipped = skipNonCode(text, i, false)
    if (skipped.kind !== 'none') {
      i = skipped.nextIndex
      continue
    }
    const ch = text[i]
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (ch === '=' && paren === 0 && bracket === 0 && brace === 0) {
      const prev = text[i - 1]
      const next = text[i + 1]
      if (next !== '=' && next !== '>' && prev !== '!' && prev !== '<' && prev !== '>' && prev !== '=') {
        return i
      }
    }
    i += 1
  }
  return -1
}

/** Finds the index of the first top-level `:` inside an object destructuring entry. */
function findTopLevelColon(text: string): number {
  let paren = 0
  let bracket = 0
  let brace = 0
  let i = 0
  while (i < text.length) {
    const skipped = skipNonCode(text, i, false)
    if (skipped.kind !== 'none') {
      i = skipped.nextIndex
      continue
    }
    const ch = text[i]
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (ch === ':' && paren === 0 && bracket === 0 && brace === 0) {
      return i
    }
    i += 1
  }
  return -1
}

/** Extracts all bound variable names from a JS binding pattern (identifier, object, or array). */
export function extractBindingNames(pattern: string): string[] {
  const trimmed = pattern.trim()
  if (trimmed.length === 0) {
    return []
  }
  if (trimmed.startsWith('...')) {
    return extractBindingNames(trimmed.slice(3))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1)
    const entries = splitTopLevelCommas(inner)
    const names: string[] = []
    for (const entry of entries) {
      const e = entry.trim()
      if (!e) continue
      if (e.startsWith('...')) {
        names.push(...extractBindingNames(e.slice(3)))
        continue
      }
      const colonIdx = findTopLevelColon(e)
      if (colonIdx !== -1) {
        const right = e.slice(colonIdx + 1).trim()
        const eqIdx = findTopLevelEquals(right)
        const target = eqIdx !== -1 ? right.slice(0, eqIdx).trim() : right
        names.push(...extractBindingNames(target))
      } else {
        const eqIdx = findTopLevelEquals(e)
        const target = eqIdx !== -1 ? e.slice(0, eqIdx).trim() : e
        names.push(...extractBindingNames(target))
      }
    }
    return names
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1)
    const entries = splitTopLevelCommas(inner)
    const names: string[] = []
    for (const entry of entries) {
      const e = entry.trim()
      if (!e) continue
      if (e.startsWith('...')) {
        names.push(...extractBindingNames(e.slice(3)))
        continue
      }
      const eqIdx = findTopLevelEquals(e)
      const target = eqIdx !== -1 ? e.slice(0, eqIdx).trim() : e
      names.push(...extractBindingNames(target))
    }
    return names
  }
  const ident = readIdent(trimmed, 0)
  return ident && ident.end === trimmed.length ? [ident.word] : []
}

function stripTrailingSemicolon(stmt: string): string {
  return stmt.trim().replace(/;+$/, '').trim()
}

function transformImportStatement(
  stmt: string,
  seq: number,
  bindings: string[]
): string | null {
  const clean = stripTrailingSemicolon(stmt)
  // Side-effect import: import "./foo.ts"
  const sideEffect = /^import\s+(['"])(.+)\1$/.exec(clean)
  if (sideEffect) {
    return `await __import__(${JSON.stringify(sideEffect[2])});`
  }

  // Match `import <clause> from "<spec>"` (supporting optional import attributes `with { ... }`)
  const fromMatch = /^import\s+([\s\S]+?)\s+from\s+(['"])([^'"]+)\2(?:\s+with\s+\{[\s\S]*\})?$/.exec(
    clean
  )
  if (!fromMatch) {
    return null
  }
  const clause = fromMatch[1].trim()
  const specifier = fromMatch[3]
  const modVar = `__pg_mod_${seq}`
  const lines: string[] = [`const ${modVar} = await __import__(${JSON.stringify(specifier)});`]

  // Namespace only: * as ns
  const nsOnly = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause)
  if (nsOnly) {
    bindings.push(nsOnly[1])
    lines.push(`globalThis[${JSON.stringify(nsOnly[1])}] = ${modVar};`)
    return `{ ${lines.join(' ')} }`
  }

  // Named only: { a, b as c }
  const namedOnly = /^\{([\s\S]*)\}$/.exec(clause)
  if (namedOnly) {
    appendNamedImports(namedOnly[1], modVar, lines, bindings)
    return `{ ${lines.join(' ')} }`
  }

  // Default + named: def, { a, b as c }
  const defAndNamed = /^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/.exec(clause)
  if (defAndNamed) {
    bindings.push(defAndNamed[1])
    lines.push(
      `globalThis[${JSON.stringify(defAndNamed[1])}] = "default" in ${modVar} ? ${modVar}.default : ${modVar};`
    )
    appendNamedImports(defAndNamed[2], modVar, lines, bindings)
    return `{ ${lines.join(' ')} }`
  }

  // Default + namespace: def, * as ns
  const defAndNs = /^([A-Za-z_$][\w$]*)\s*,\s*\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clause)
  if (defAndNs) {
    bindings.push(defAndNs[1], defAndNs[2])
    lines.push(
      `globalThis[${JSON.stringify(defAndNs[1])}] = "default" in ${modVar} ? ${modVar}.default : ${modVar};`
    )
    lines.push(`globalThis[${JSON.stringify(defAndNs[2])}] = ${modVar};`)
    return `{ ${lines.join(' ')} }`
  }

  // Default only: def
  const defOnly = /^([A-Za-z_$][\w$]*)$/.exec(clause)
  if (defOnly) {
    bindings.push(defOnly[1])
    lines.push(
      `globalThis[${JSON.stringify(defOnly[1])}] = "default" in ${modVar} ? ${modVar}.default : ${modVar};`
    )
    return `{ ${lines.join(' ')} }`
  }

  return null
}

function appendNamedImports(
  namedBody: string,
  modVar: string,
  lines: string[],
  bindings: string[]
): void {
  for (const part of splitTopLevelCommas(namedBody)) {
    const clean = part.replace(/^type\s+/, '').trim()
    if (!clean) continue
    const asMatch = /^([A-Za-z_$][\w$]*|['"][^'"]+['"])\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clean)
    if (asMatch) {
      const exported = asMatch[1].replace(/^['"]|['"]$/g, '')
      const local = asMatch[2]
      bindings.push(local)
      lines.push(`globalThis[${JSON.stringify(local)}] = ${modVar}[${JSON.stringify(exported)}];`)
    } else {
      const ident = readIdent(clean, 0)
      if (ident && ident.end === clean.length) {
        bindings.push(ident.word)
        lines.push(
          `globalThis[${JSON.stringify(ident.word)}] = ${modVar}[${JSON.stringify(ident.word)}];`
        )
      }
    }
  }
}

function transformVariableDeclaration(
  stmt: string,
  seq: number,
  bindings: string[]
): string | null {
  const match = /^(const|let|var)\s+([\s\S]+)$/.exec(stripTrailingSemicolon(stmt))
  if (!match) {
    return null
  }
  const declarators = splitTopLevelCommas(match[2])
  const out: string[] = []
  let idx = 0

  for (const decl of declarators) {
    idx += 1
    const eqIdx = findTopLevelEquals(decl)
    if (eqIdx === -1) {
      const ident = readIdent(decl.trim(), 0)
      if (ident && ident.end === decl.trim().length) {
        bindings.push(ident.word)
        out.push(`globalThis[${JSON.stringify(ident.word)}] = undefined;`)
      } else {
        out.push(`${match[1]} ${decl};`)
      }
      continue
    }

    const lhs = decl.slice(0, eqIdx).trim()
    const rhs = decl.slice(eqIdx + 1).trim()
    const simpleIdent = readIdent(lhs, 0)
    if (simpleIdent && simpleIdent.end === lhs.length) {
      bindings.push(simpleIdent.word)
      out.push(`globalThis[${JSON.stringify(simpleIdent.word)}] = (${rhs});`)
      continue
    }

    // Destructuring pattern: evaluate RHS in outer async scope (so `await` and existing globals
    // with the same name resolve without TDZ), then bind extracted identifiers onto globalThis.
    const names = extractBindingNames(lhs)
    if (names.length === 0) {
      out.push(`${match[1]} ${decl};`)
      continue
    }
    bindings.push(...names)
    const rhsVar = `__pg_rhs_${seq}_${idx}`
    const assignments = names
      .map((name) => `globalThis[${JSON.stringify(name)}] = ${name};`)
      .join(' ')
    out.push(
      `{ const ${rhsVar} = (${rhs}); await (async () => { const ${lhs} = ${rhsVar}; ${assignments} })(); }`
    )
  }

  return out.join('\n')
}

function isExpressionStatement(stmt: string): boolean {
  const clean = stripTrailingSemicolon(stmt)
  if (clean.length === 0) {
    return false
  }
  const lead = skipLeadingTrivia(clean)
  if (lead >= clean.length) {
    return false
  }
  // Standalone blocks `{ ... }` are not expressions unless parenthesized `({ ... })`.
  if (clean[lead] === '{') {
    return false
  }
  const ident = readIdent(clean, lead)
  if (ident) {
    if (STATEMENT_KEYWORDS.has(ident.word)) {
      return false
    }
    if (ident.word === 'async') {
      const afterAsync = skipLeadingTrivia(clean, ident.end)
      const nextIdent = readIdent(clean, afterAsync)
      if (nextIdent?.word === 'function') {
        return false
      }
    }
    // Check for labeled statement (`label: ...`)
    const afterIdent = skipLeadingTrivia(clean, ident.end)
    if (clean[afterIdent] === ':') {
      return false
    }
  }
  return true
}

/**
 * Checks whether a raw cell looks like a standalone object literal expression `{ a: 1, b: 2 }`
 * that would fail JS parsing as a block statement unless parenthesized.
 */
export function maybeWrapStandaloneObjectLiteral(rawCode: string): string {
  const lead = skipLeadingTrivia(rawCode)
  const leading = rawCode.slice(0, lead)
  const body = rawCode.slice(lead).trim()
  if (body.startsWith('{') && body.endsWith('}') && !body.includes(';')) {
    return `${leading}(${body})`
  }
  return rawCode
}

/**
 * Transforms transpiled JavaScript into an async function body that persists top-level bindings
 * on `globalThis` across cells and returns the value of the last expression statement.
 */
export function transformCellCode(jsCode: string): TransformResult {
  const statements = splitTopLevelStatements(jsCode)
  const bindings: string[] = []
  const outputLines: string[] = []

  for (let i = 0; i < statements.length; i++) {
    const isLast = i === statements.length - 1
    let stmt = statements[i]
    const leadIdx = skipLeadingTrivia(stmt)
    const leadingTrivia = stmt.slice(0, leadIdx)
    stmt = stmt.slice(leadIdx)
    if (stmt.length === 0) {
      continue
    }

    // Handle `export default <expr>` / `export const|let|var|function|class ...`
    if (/^export\s+default\b/.test(stmt)) {
      const expr = stripTrailingSemicolon(stmt.replace(/^export\s+default\s+/, ''))
      if (isLast) {
        outputLines.push(`${leadingTrivia}return (${expr});`)
      } else {
        outputLines.push(`${leadingTrivia}(${expr});`)
      }
      continue
    }
    if (/^export\s+(const|let|var|async\s+function|function|class)\b/.test(stmt)) {
      stmt = stmt.replace(/^export\s+/, '')
    }

    // 1. Top-level imports
    if (/^import\b/.test(stmt) && !/^import\s*\(/.test(stmt) && !/^import\s*\./.test(stmt)) {
      const transformed = transformImportStatement(stmt, i, bindings)
      if (transformed !== null) {
        outputLines.push(`${leadingTrivia}${transformed}`)
        continue
      }
    }

    // 2. Top-level variable declarations
    if (/^(const|let|var)\b/.test(stmt)) {
      const transformed = transformVariableDeclaration(stmt, i, bindings)
      if (transformed !== null) {
        outputLines.push(`${leadingTrivia}${transformed}`)
        continue
      }
    }

    // 3. Top-level function / async function / generator declarations
    const fnMatch = /^(async\s+)?function(\s*\*)?\s+([A-Za-z_$][\w$]*)\b/.exec(stmt)
    if (fnMatch) {
      const name = fnMatch[3]
      bindings.push(name)
      outputLines.push(
        `${leadingTrivia}globalThis[${JSON.stringify(name)}] = ${stripTrailingSemicolon(stmt)};`
      )
      continue
    }

    // 4. Top-level class declarations
    const classMatch = /^class\s+([A-Za-z_$][\w$]*)\b/.exec(stmt)
    if (classMatch) {
      const name = classMatch[1]
      bindings.push(name)
      outputLines.push(
        `${leadingTrivia}globalThis[${JSON.stringify(name)}] = ${stripTrailingSemicolon(stmt)};`
      )
      continue
    }

    // 5. Final expression statement -> auto-return for Jupyter execute_result
    if (isLast && isExpressionStatement(stmt)) {
      const expr = stripTrailingSemicolon(stmt)
      outputLines.push(`${leadingTrivia}return (${expr});`)
      continue
    }

    outputLines.push(`${leadingTrivia}${stmt}`)
  }

  return {
    body: outputLines.join('\n'),
    bindings
  }
}
