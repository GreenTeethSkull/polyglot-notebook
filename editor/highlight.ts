// Fast, zero-dependency, XSS-safe syntax highlighter for TS/JS, Rust, R, Python, and JSON.
// Emits `<span class="tok-*">` elements styled via `--syn-*` CSS variables synchronized to
// Orca's active theme (Dracula, Catppuccin, GitHub, VS Code Default, etc.).

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function span(kind: string, text: string): string {
  return `<span class="tok-${kind}">${escapeHtml(text)}</span>`
}

const JS_KEYWORDS = new Set([
  'import', 'export', 'from', 'as', 'default', 'const', 'let', 'var', 'function', 'async',
  'await', 'return', 'class', 'extends', 'implements', 'interface', 'type', 'enum', 'new',
  'if', 'else', 'for', 'of', 'in', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'void', 'delete', 'public',
  'private', 'protected', 'readonly', 'static', 'this', 'super', 'yield', 'declare',
  'namespace', 'abstract', 'override', 'satisfies', 'keyof', 'infer', 'is', 'asserts'
])

const JS_TYPES = new Set([
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'object', 'bigint', 'symbol',
  'Promise', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error',
  'TypeError', 'RangeError', 'SyntaxError', 'Uint8Array', 'Buffer', 'URL', 'Response',
  'Request', 'Headers', 'FormData', 'ReadableStream', 'Record', 'Partial', 'Required',
  'Pick', 'Omit', 'Readonly', 'ReturnType', 'Awaited', 'Bun', 'JSON', 'Math', 'Object',
  'Number', 'String', 'Boolean', 'Symbol', 'BigInt', 'Intl', 'Reflect', 'Proxy'
])

const JS_CONSTANTS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'])

const RUST_KEYWORDS = new Set([
  'let', 'mut', 'fn', 'pub', 'struct', 'enum', 'impl', 'trait', 'for', 'in', 'while', 'loop',
  'if', 'else', 'match', 'return', 'use', 'mod', 'crate', 'super', 'self', 'where', 'async',
  'await', 'move', 'ref', 'const', 'static', 'type', 'unsafe', 'extern', 'as', 'dyn',
  'break', 'continue', 'macro_rules'
])

const RUST_TYPES = new Set([
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
  'f32', 'f64', 'bool', 'char', 'str', 'Self', 'String', 'Vec', 'Option', 'Result', 'Box',
  'Rc', 'Arc', 'Cell', 'RefCell', 'Mutex', 'RwLock', 'HashMap', 'HashSet', 'BTreeMap',
  'BTreeSet', 'Path', 'PathBuf', 'OsStr', 'OsString', 'Cow', 'Pin', 'Future'
])

const RUST_CONSTANTS = new Set(['true', 'false', 'Some', 'None', 'Ok', 'Err'])

const PYTHON_KEYWORDS = new Set([
  'import', 'from', 'as', 'def', 'async', 'await', 'return', 'class', 'if', 'elif', 'else',
  'for', 'in', 'while', 'break', 'continue', 'pass', 'try', 'except', 'finally', 'raise',
  'with', 'yield', 'lambda', 'global', 'nonlocal', 'del', 'assert', 'and', 'or', 'not', 'is',
  'match', 'case'
])

const PYTHON_TYPES = new Set([
  'int', 'float', 'str', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes', 'object', 'type',
  'Any', 'Optional', 'Union', 'List', 'Dict', 'Set', 'Tuple', 'Callable', 'Iterable'
])

const PYTHON_CONSTANTS = new Set(['True', 'False', 'None'])

const R_KEYWORDS = new Set([
  'function', 'if', 'else', 'for', 'in', 'while', 'repeat', 'next', 'break', 'return',
  'library', 'require'
])

const R_CONSTANTS = new Set(['TRUE', 'FALSE', 'T', 'F', 'NULL', 'NA', 'NaN', 'Inf', 'NA_integer_', 'NA_real_', 'NA_character_'])

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  )
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

function isPascalCase(word: string): boolean {
  return word.length >= 2 && word[0] >= 'A' && word[0] <= 'Z' && /[a-z]/.test(word)
}

function nextNonSpaceChar(code: string, from: number): string {
  let i = from
  while (i < code.length && (code[i] === ' ' || code[i] === '\t')) {
    i += 1
  }
  return code[i] ?? ''
}

function highlightStringContent(raw: string): string {
  // Highlight escape sequences inside quoted strings (`\n`, `\"`, `\x1b`, `\u{...}`).
  let out = ''
  let i = 0
  let plainStart = 0
  while (i < raw.length) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      if (i > plainStart) out += span('string', raw.slice(plainStart, i))
      let end = i + 2
      if (raw[i + 1] === 'x') end = Math.min(raw.length, i + 4)
      else if (raw[i + 1] === 'u') {
        if (raw[i + 2] === '{') {
          const close = raw.indexOf('}', i + 3)
          end = close !== -1 ? close + 1 : Math.min(raw.length, i + 6)
        } else {
          end = Math.min(raw.length, i + 6)
        }
      }
      out += span('escape', raw.slice(i, end))
      i = end
      plainStart = i
    } else {
      i += 1
    }
  }
  if (plainStart < raw.length) {
    out += span('string', raw.slice(plainStart))
  }
  return out
}

function normalizeLang(language: string): 'js' | 'rust' | 'python' | 'r' | 'json' | 'plain' {
  const lower = (language || '').toLowerCase().trim()
  if (
    lower === 'ts' ||
    lower === 'tsx' ||
    lower === 'typescript' ||
    lower === 'js' ||
    lower === 'jsx' ||
    lower === 'javascript' ||
    lower === 'bun' ||
    lower === 'tslab' ||
    lower === 'jslab' ||
    lower === 'node'
  ) {
    return 'js'
  }
  if (lower === 'rust' || lower === 'rs' || lower === 'evcxr') return 'rust'
  if (lower === 'python' || lower === 'py' || lower === 'python3') return 'python'
  if (lower === 'r' || lower === 'ir') return 'r'
  if (lower === 'json' || lower === 'jsonc') return 'json'
  return 'plain'
}

function highlightJsLike(code: string, isJson = false): string {
  let out = ''
  let i = 0
  let prevSig = ''

  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]

    // Line comment
    if (ch === '/' && next === '/') {
      let end = i + 2
      while (end < code.length && code[end] !== '\n') end += 1
      out += span('comment', code.slice(i, end))
      i = end
      continue
    }

    // Block comment
    if (ch === '/' && next === '*') {
      let end = i + 2
      while (end < code.length - 1 && !(code[end] === '*' && code[end + 1] === '/')) end += 1
      end = Math.min(code.length, end + 2)
      out += span('comment', code.slice(i, end))
      i = end
      continue
    }

    // Single or double quoted string
    if (ch === '"' || ch === '\'') {
      const quote = ch
      let end = i + 1
      while (end < code.length) {
        if (code[end] === '\\') {
          end += 2
          continue
        }
        if (code[end] === quote) {
          end += 1
          break
        }
        if (code[end] === '\n') break
        end += 1
      }
      const raw = code.slice(i, end)
      if (isJson && nextNonSpaceChar(code, end) === ':') {
        out += span('property', raw)
      } else {
        out += highlightStringContent(raw)
      }
      prevSig = quote
      i = end
      continue
    }

    // Template literal with `${ ... }` interpolation highlighting
    if (!isJson && ch === '`') {
      out += span('string', '`')
      i += 1
      let segStart = i
      while (i < code.length) {
        if (code[i] === '\\') {
          i += 2
          continue
        }
        if (code[i] === '`') {
          if (i > segStart) out += highlightStringContent(code.slice(segStart, i))
          out += span('string', '`')
          i += 1
          segStart = i
          break
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          if (i > segStart) out += highlightStringContent(code.slice(segStart, i))
          out += span('keyword', '${')
          i += 2
          const exprStart = i
          let depth = 1
          while (i < code.length && depth > 0) {
            if (code[i] === '\\') {
              i += 2
              continue
            }
            if (code[i] === '\'' || code[i] === '"') {
              const q = code[i]
              i += 1
              while (i < code.length && code[i] !== q) {
                i += code[i] === '\\' ? 2 : 1
              }
              if (i < code.length) i += 1
              continue
            }
            if (code[i] === '{') depth += 1
            else if (code[i] === '}') depth -= 1
            if (depth > 0) i += 1
          }
          out += highlightJsLike(code.slice(exprStart, i), false)
          if (i < code.length && code[i] === '}') {
            out += span('keyword', '}')
            i += 1
          }
          segStart = i
          continue
        }
        i += 1
      }
      if (segStart < i) {
        out += highlightStringContent(code.slice(segStart, i))
      }
      prevSig = '`'
      continue
    }

    // Decorator (`@Component`)
    if (!isJson && ch === '@' && next && isIdentStart(next)) {
      let end = i + 2
      while (end < code.length && isIdentPart(code[end])) end += 1
      out += span('decorator', code.slice(i, end))
      prevSig = '@'
      i = end
      continue
    }

    // Number literal
    if (isDigit(ch) || (ch === '.' && next !== undefined && isDigit(next))) {
      let end = i + 1
      while (end < code.length && /[0-9a-fA-FxXoObBeE_.\-+]/.test(code[end])) {
        if ((code[end] === '-' || code[end] === '+') && code[end - 1] !== 'e' && code[end - 1] !== 'E') {
          break
        }
        end += 1
      }
      if (code[end] === 'n') end += 1
      out += span('number', code.slice(i, end))
      prevSig = '0'
      i = end
      continue
    }

    // Identifiers, keywords, types, constants, functions
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < code.length && isIdentPart(code[end])) end += 1
      const word = code.slice(i, end)
      const after = nextNonSpaceChar(code, end)

      if (JS_CONSTANTS.has(word)) {
        out += span('constant', word)
      } else if (!isJson && JS_KEYWORDS.has(word)) {
        out += span('keyword', word)
      } else if (!isJson && after === '(' && prevSig !== 'new') {
        out += span('function', word)
      } else if (!isJson && (JS_TYPES.has(word) || isPascalCase(word))) {
        out += span('type', word)
      } else {
        out += span('variable', word)
      }
      prevSig = word
      i = end
      continue
    }

    // Operators (leave `:` as punctuation so type annotations and object keys stay clean)
    if (!isJson && '=+-*/%&|^!<>?~'.includes(ch)) {
      let end = i + 1
      if (
        (ch === '=' && (next === '=' || next === '>')) ||
        (ch === '!' && next === '=') ||
        (ch === '<' && (next === '=' || next === '<')) ||
        (ch === '>' && (next === '=' || next === '>')) ||
        (ch === '&' && next === '&') ||
        (ch === '|' && next === '|') ||
        (ch === '?' && (next === '?' || next === '.')) ||
        (ch === '+' && (next === '+' || next === '=')) ||
        (ch === '-' && (next === '-' || next === '=')) ||
        (ch === '*' && (next === '*' || next === '='))
      ) {
        end += 1
        if (code[end] === '=' && (ch === '=' || ch === '!')) end += 1
      }
      out += span('operator', code.slice(i, end))
      prevSig = ch
      i = end
      continue
    }

    // Whitespace or punctuation
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      out += ch
    } else {
      out += span('punctuation', ch)
      prevSig = ch
    }
    i += 1
  }

  return out
}

function highlightRust(code: string): string {
  let out = ''
  let i = 0

  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]

    // Line comment
    if (ch === '/' && next === '/') {
      let end = i + 2
      while (end < code.length && code[end] !== '\n') end += 1
      out += span('comment', code.slice(i, end))
      i = end
      continue
    }

    // Block comment (Rust allows nesting)
    if (ch === '/' && next === '*') {
      let end = i + 2
      let depth = 1
      while (end < code.length - 1 && depth > 0) {
        if (code[end] === '/' && code[end + 1] === '*') {
          depth += 1
          end += 2
        } else if (code[end] === '*' && code[end + 1] === '/') {
          depth -= 1
          end += 2
        } else {
          end += 1
        }
      }
      out += span('comment', code.slice(i, end))
      i = end
      continue
    }

    // Attribute #[...] or #![...]
    if (ch === '#' && (next === '[' || (next === '!' && code[i + 2] === '['))) {
      let end = i + 1
      let depth = 0
      while (end < code.length) {
        if (code[end] === '[') depth += 1
        else if (code[end] === ']') {
          depth -= 1
          if (depth === 0) {
            end += 1
            break
          }
        }
        end += 1
      }
      out += span('decorator', code.slice(i, end))
      i = end
      continue
    }

    // Double-quoted string
    if (ch === '"') {
      let end = i + 1
      while (end < code.length) {
        if (code[end] === '\\') {
          end += 2
          continue
        }
        if (code[end] === '"') {
          end += 1
          break
        }
        end += 1
      }
      out += highlightStringContent(code.slice(i, end))
      i = end
      continue
    }

    // Lifetime `'a` or char literal `'x'`
    if (ch === '\'') {
      if (next === '\\' || code[i + 2] === '\'') {
        let end = i + 1
        while (end < code.length) {
          if (code[end] === '\\') {
            end += 2
            continue
          }
          if (code[end] === '\'') {
            end += 1
            break
          }
          if (code[end] === '\n') break
          end += 1
        }
        out += highlightStringContent(code.slice(i, end))
        i = end
        continue
      }
      if (next && isIdentStart(next)) {
        let end = i + 2
        while (end < code.length && isIdentPart(code[end])) end += 1
        out += span('type', code.slice(i, end))
        i = end
        continue
      }
    }

    // Number literal (supports Rust suffixes like 42_i32, 0xff_u8)
    if (isDigit(ch)) {
      let end = i + 1
      while (end < code.length && /[0-9a-fA-FxXoObB_iuIUfF.]/.test(code[end])) {
        if (code[end] === '.' && code[end + 1] === '.') break
        end += 1
      }
      out += span('number', code.slice(i, end))
      i = end
      continue
    }

    // Identifiers, keywords, types, macros (`println!`), functions
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < code.length && isIdentPart(code[end])) end += 1
      const word = code.slice(i, end)

      if (code[end] === '!') {
        out += span('function', `${word}!`)
        i = end + 1
        continue
      }
      const after = nextNonSpaceChar(code, end)
      if (RUST_CONSTANTS.has(word)) {
        out += span('constant', word)
      } else if (RUST_KEYWORDS.has(word)) {
        out += span('keyword', word)
      } else if (RUST_TYPES.has(word) || isPascalCase(word)) {
        out += span('type', word)
      } else if (after === '(') {
        out += span('function', word)
      } else {
        out += span('variable', word)
      }
      i = end
      continue
    }

    if ('=+-*/%&|^!<>?'.includes(ch)) {
      out += span('operator', ch)
      i += 1
      continue
    }

    out += ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' ? ch : span('punctuation', ch)
    i += 1
  }

  return out
}

function highlightHashCommentLang(
  code: string,
  keywords: ReadonlySet<string>,
  types: ReadonlySet<string>,
  constants: ReadonlySet<string>
): string {
  let out = ''
  let i = 0

  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]

    if (ch === '#') {
      let end = i + 1
      while (end < code.length && code[end] !== '\n') end += 1
      out += span('comment', code.slice(i, end))
      i = end
      continue
    }

    if (ch === '"' || ch === '\'') {
      const triple = code.slice(i, i + 3) === ch.repeat(3)
      const delim = triple ? ch.repeat(3) : ch
      let end = i + delim.length
      while (end < code.length) {
        if (code[end] === '\\') {
          end += 2
          continue
        }
        if (code.startsWith(delim, end)) {
          end += delim.length
          break
        }
        if (!triple && code[end] === '\n') break
        end += 1
      }
      out += highlightStringContent(code.slice(i, end))
      i = end
      continue
    }

    if (ch === '@' && next && isIdentStart(next)) {
      let end = i + 2
      while (end < code.length && isIdentPart(code[end])) end += 1
      out += span('decorator', code.slice(i, end))
      i = end
      continue
    }

    if (isDigit(ch)) {
      let end = i + 1
      while (end < code.length && /[0-9a-fA-FxXoObBeE_.]/.test(code[end])) end += 1
      out += span('number', code.slice(i, end))
      i = end
      continue
    }

    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < code.length && isIdentPart(code[end])) end += 1
      const word = code.slice(i, end)
      const after = nextNonSpaceChar(code, end)
      if (constants.has(word)) out += span('constant', word)
      else if (keywords.has(word)) out += span('keyword', word)
      else if (types.has(word) || isPascalCase(word)) out += span('type', word)
      else if (after === '(') out += span('function', word)
      else out += span('variable', word)
      i = end
      continue
    }

    if ('=+-*/%&|^!<>~'.includes(ch)) {
      out += span('operator', ch)
      i += 1
      continue
    }

    out += ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' ? ch : span('punctuation', ch)
    i += 1
  }

  return out
}

/** Highlights source code into safe HTML spans styled by `--syn-*` theme variables. */
export function highlightCode(code: string, language: string): string {
  if (!code) return ''
  const kind = normalizeLang(language)
  switch (kind) {
    case 'js':
      return highlightJsLike(code, false)
    case 'json':
      return highlightJsLike(code, true)
    case 'rust':
      return highlightRust(code)
    case 'python':
      return highlightHashCommentLang(code, PYTHON_KEYWORDS, PYTHON_TYPES, PYTHON_CONSTANTS)
    case 'r':
      return highlightHashCommentLang(code, R_KEYWORDS, new Set(), R_CONSTANTS)
    default:
      return escapeHtml(code)
  }
}
