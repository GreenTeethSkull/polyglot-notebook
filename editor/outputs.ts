// Renders Jupyter nbformat outputs safely inside Orca's isolated editor frame.
// Supports ANSI streams, execute_result/display_data (PNG/JPEG/SVG/HTML/JSON/Markdown/text), and tracebacks.

import { joinSource, type MimeBundle, type NotebookOutput } from '../shared/nbformat.ts'
import { ansiToHtml } from './ansi.ts'
import { renderMarkdown } from './markdown.ts'

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
  'base',
  'form'
])

/** Sanitizes HTML or SVG snippets via DOMParser by removing active tags and event handlers. */
export function sanitizeFragment(markup: string, mimeType: 'text/html' | 'image/svg+xml'): Node {
  const parser = new DOMParser()
  const doc = parser.parseFromString(
    mimeType === 'image/svg+xml' ? markup.trim() : markup,
    mimeType
  )

  const walk = (node: Element): void => {
    const children = Array.from(node.children)
    for (const child of children) {
      if (FORBIDDEN_TAGS.has(child.tagName.toLowerCase())) {
        child.remove()
        continue
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        const val = attr.value.trim().toLowerCase()
        if (name.startsWith('on')) {
          child.removeAttribute(attr.name)
        } else if (
          (name === 'href' || name === 'src' || name === 'xlink:href') &&
          (val.startsWith('javascript:') || val.startsWith('vbscript:'))
        ) {
          child.removeAttribute(attr.name)
        }
      }
      walk(child)
    }
  }

  if (mimeType === 'image/svg+xml') {
    const root = doc.documentElement
    if (!root || root.tagName.toLowerCase() === 'parsererror') {
      const pre = document.createElement('pre')
      pre.className = 'nb-output-result'
      pre.textContent = markup
      return pre
    }
    walk(root)
    return document.importNode(root, true)
  }

  walk(doc.body)
  const frag = document.createDocumentFragment()
  // Important: `importNode` clones without detaching from `doc.body`, so iterate a static snapshot
  // instead of `while (doc.body.firstChild)` (which would loop forever and freeze the frame).
  for (const child of Array.from(doc.body.childNodes)) {
    frag.appendChild(document.importNode(child, true))
  }
  return frag
}

function readMimeText(bundle: MimeBundle, key: string): string | null {
  if (!(key in bundle)) return null
  const val = bundle[key]
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return joinSource(val)
  return null
}

function renderMimeBundle(bundle: MimeBundle): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'nb-output-item'

  // 1. Raster images (PNG / JPEG / WebP)
  for (const mime of ['image/png', 'image/jpeg', 'image/webp'] as const) {
    const b64 = readMimeText(bundle, mime)
    if (b64) {
      const img = document.createElement('img')
      img.className = 'nb-output-image'
      img.alt = 'Notebook output image'
      img.src = `data:${mime};base64,${b64.replace(/\s+/g, '')}`
      wrap.appendChild(img)
      return wrap
    }
  }

  // 2. Inline SVG
  const svg = readMimeText(bundle, 'image/svg+xml')
  if (svg) {
    wrap.classList.add('nb-output-svg')
    wrap.appendChild(sanitizeFragment(svg, 'image/svg+xml'))
    return wrap
  }

  // 3. Rich HTML (tables, charts, formatted output)
  const html = readMimeText(bundle, 'text/html')
  if (html) {
    wrap.classList.add('nb-output-html')
    wrap.appendChild(sanitizeFragment(html, 'text/html'))
    return wrap
  }

  // 4. Structured JSON
  if ('application/json' in bundle) {
    const pre = document.createElement('pre')
    pre.className = 'nb-output-result'
    try {
      pre.textContent = JSON.stringify(bundle['application/json'], null, 2)
    } catch {
      pre.textContent = String(bundle['application/json'])
    }
    wrap.appendChild(pre)
    return wrap
  }

  // 5. Markdown output
  const md = readMimeText(bundle, 'text/markdown')
  if (md) {
    const div = document.createElement('div')
    div.className = 'nb-md-preview'
    div.style.padding = '4px 0'
    div.innerHTML = renderMarkdown(md)
    wrap.appendChild(div)
    return wrap
  }

  // 6. Plain text (with ANSI color support)
  const plain = readMimeText(bundle, 'text/plain')
  const pre = document.createElement('pre')
  pre.className = 'nb-output-result'
  pre.innerHTML = ansiToHtml(plain ?? '')
  wrap.appendChild(pre)
  return wrap
}

/** Renders an array of Jupyter outputs into a container element. */
export function renderOutputs(outputs: readonly NotebookOutput[]): HTMLElement {
  const container = document.createElement('div')
  container.className = 'nb-outputs'

  for (const output of outputs) {
    if (output.output_type === 'stream') {
      const wrap = document.createElement('div')
      wrap.className = 'nb-output-item'
      const pre = document.createElement('pre')
      pre.className =
        output.name === 'stderr' ? 'nb-output-stream nb-output-stderr' : 'nb-output-stream'
      pre.innerHTML = ansiToHtml(joinSource(output.text))
      wrap.appendChild(pre)
      container.appendChild(wrap)
      continue
    }

    if (output.output_type === 'execute_result' || output.output_type === 'display_data') {
      container.appendChild(renderMimeBundle(output.data))
      continue
    }

    if (output.output_type === 'error') {
      const box = document.createElement('div')
      box.className = 'nb-output-error'
      const title = document.createElement('div')
      title.className = 'nb-output-error-title'
      title.textContent = output.evalue ? `${output.ename}: ${output.evalue}` : output.ename
      box.appendChild(title)

      if (output.traceback.length > 0) {
        const pre = document.createElement('pre')
        pre.innerHTML = ansiToHtml(output.traceback.join('\n'))
        box.appendChild(pre)
      }
      container.appendChild(box)
    }
  }

  return container
}
