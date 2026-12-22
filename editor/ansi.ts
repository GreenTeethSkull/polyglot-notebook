// Safe ANSI SGR escape code to HTML converter for notebook streams and tracebacks.
// Handles carriage-return line overwrites (`\r`) and standard/bright/256/truecolor codes.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Resolves `\r` overwrites on each line (such as progress bars) without touching `\r\n`. */
function applyCarriageReturns(input: string): string {
  const normalized = input.replace(/\r\n/g, '\n')
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      return parts[parts.length - 1] ?? ''
    })
    .join('\n')
}

const ANSI_RE = /\x1b\[([0-9;]*)m/g

export function ansiToHtml(raw: string): string {
  const text = applyCarriageReturns(raw)
  let bold = false
  let dim = false
  let italic = false
  let underline = false
  let fgClass = ''
  let fgStyle = ''

  let out = ''
  let lastIndex = 0
  let match: RegExpExecArray | null

  const emitText = (segment: string): void => {
    if (segment.length === 0) return
    const escaped = escapeHtml(segment)
    const classes: string[] = []
    if (bold) classes.push('ansi-bold')
    if (dim) classes.push('ansi-dim')
    if (italic) classes.push('ansi-italic')
    if (underline) classes.push('ansi-underline')
    if (fgClass) classes.push(fgClass)
    if (classes.length === 0 && !fgStyle) {
      out += escaped
      return
    }
    const clsAttr = classes.length > 0 ? ` class="${classes.join(' ')}"` : ''
    const styleAttr = fgStyle ? ` style="color:${fgStyle}"` : ''
    out += `<span${clsAttr}${styleAttr}>${escaped}</span>`
  }

  ANSI_RE.lastIndex = 0
  while ((match = ANSI_RE.exec(text)) !== null) {
    emitText(text.slice(lastIndex, match.index))
    lastIndex = ANSI_RE.lastIndex
    const codes = (match[1] || '0').split(';').map((c) => Number.parseInt(c, 10) || 0)

    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]
      if (code === 0) {
        bold = false
        dim = false
        italic = false
        underline = false
        fgClass = ''
        fgStyle = ''
      } else if (code === 1) {
        bold = true
      } else if (code === 2) {
        dim = true
      } else if (code === 3) {
        italic = true
      } else if (code === 4) {
        underline = true
      } else if (code === 22) {
        bold = false
        dim = false
      } else if (code === 23) {
        italic = false
      } else if (code === 24) {
        underline = false
      } else if (code === 39) {
        fgClass = ''
        fgStyle = ''
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        fgClass = `ansi-fg-${code}`
        fgStyle = ''
      } else if (code === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
        const r = Math.min(255, Math.max(0, codes[i + 2]))
        const g = Math.min(255, Math.max(0, codes[i + 3]))
        const b = Math.min(255, Math.max(0, codes[i + 4]))
        fgClass = ''
        fgStyle = `rgb(${r},${g},${b})`
        i += 4
      } else if (code === 38 && codes[i + 1] === 5 && i + 2 < codes.length) {
        fgClass = ''
        fgStyle = xterm256ToHex(codes[i + 2])
        i += 2
      }
    }
  }

  emitText(text.slice(lastIndex))
  return out
}

function xterm256ToHex(n: number): string {
  if (n < 16) {
    const basic = [
      '#6b7280', '#ef4444', '#22c55e', '#eab308', '#3b82f6', '#c084fc', '#06b6d4', '#d1d5db',
      '#9ca3af', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#e879f9', '#22d3ee', '#f9fafb'
    ]
    return basic[n] ?? '#e5e7eb'
  }
  if (n >= 232 && n <= 255) {
    const gray = 8 + (n - 232) * 10
    return `rgb(${gray},${gray},${gray})`
  }
  const idx = n - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const scale = [0, 95, 135, 175, 215, 255]
  return `rgb(${scale[r] ?? 0},${scale[g] ?? 0},${scale[b] ?? 0})`
}
