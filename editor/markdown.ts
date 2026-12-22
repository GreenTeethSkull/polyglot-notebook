// Zero-dependency, XSS-safe GFM Markdown renderer for notebook Markdown cells and text/markdown outputs.
import { highlightCode } from './highlight.ts'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeUrl(url: string): string | null {
  const trimmed = url.trim()
  if (/^(https?:|mailto:)/i.test(trimmed)) {
    return trimmed
  }
  return null
}

function renderInline(raw: string): string {
  // Protect inline code spans first so markdown characters inside backticks stay literal.
  const codeSpans: string[] = []
  let text = raw.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const token = `\x00CODE${codeSpans.length}\x00`
    codeSpans.push(`<code>${escapeHtml(inner)}</code>`)
    return token
  })

  text = escapeHtml(text)

  // Links [label](url)
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safe = sanitizeUrl(url)
    if (!safe) return label
    return `<a href="${escapeHtml(safe)}" data-external-href="${escapeHtml(safe)}">${label}</a>`
  })

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>')

  // Restore inline code spans
  text = text.replace(/\x00CODE(\d+)\x00/g, (_m, idx: string) => codeSpans[Number(idx)] ?? '')
  return text
}

export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const html: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code blocks (accept optional info string with spaces such as ```ts title="demo")
    const fence = /^```([^\n]*)$/.exec(line)
    if (fence) {
      const lang = (fence[1] || '').trim().split(/\s+/)[0] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      i += 1 // skip closing fence
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : ''
      const body = lang ? highlightCode(codeLines.join('\n'), lang) : escapeHtml(codeLines.join('\n'))
      html.push(`<pre><code${cls}>${body}</code></pre>`)
      continue
    }

    // Blank line
    if (line.trim().length === 0) {
      i += 1
      continue
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`)
      i += 1
      continue
    }

    // Horizontal rule
    if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
      html.push('<hr />')
      i += 1
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      html.push(`<blockquote>${renderMarkdown(quoteLines.join('\n'))}</blockquote>`)
      continue
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const parseRow = (row: string): string[] =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim())

      const headers = parseRow(line)
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim().length > 0) {
        bodyRows.push(parseRow(lines[i]))
        i += 1
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${bodyRows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`)
        .join('')}</tbody>`
      html.push(`<table>${thead}${tbody}</table>`)
      continue
    }

    // Unordered or task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      let hasTasks = false
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, '')
        const task = /^\[([ xX])\]\s+(.*)$/.exec(content)
        if (task) {
          hasTasks = true
          const checked = task[1].toLowerCase() === 'x' ? ' checked' : ''
          items.push(
            `<li class="nb-task-item"><input type="checkbox" disabled${checked} /><span>${renderInline(task[2])}</span></li>`
          )
        } else {
          items.push(`<li>${renderInline(content)}</li>`)
        }
        i += 1
      }
      html.push(`<ul${hasTasks ? ' class="nb-task-list"' : ''}>${items.join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`)
        i += 1
      }
      html.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // Paragraph (coalesce contiguous plain lines; always consume at least one line to guarantee progress)
    const para: string[] = []
    const startI = i
    while (
      i < lines.length &&
      lines[i].trim().length > 0 &&
      !/^(#{1,6}\s|```|>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/.test(lines[i])
    ) {
      para.push(lines[i])
      i += 1
    }
    if (i === startI && i < lines.length) {
      para.push(lines[i])
      i += 1
    }
    html.push(`<p>${renderInline(para.join(' '))}</p>`)
  }

  return html.join('\n')
}
