import { assert, describe, test } from 'orca/testing'
import { ansiToHtml } from './ansi.ts'
import { renderMarkdown } from './markdown.ts'
import { sanitizeFragment } from './outputs.ts'

// Minimal DOM shim where `importNode` faithfully CLONES without detaching from the source tree
// (matching real Chromium DOM behavior, which catches `while (doc.body.firstChild)` infinite loops!).
class FakeElement {
  tagName: string
  children: FakeElement[] = []
  childNodes: FakeElement[] = []
  attributes: Array<{ name: string; value: string }> = []
  parent: FakeElement | null = null
  textContent = ''
  className = ''

  constructor(tagName: string, attrs: Array<{ name: string; value: string }> = []) {
    this.tagName = tagName
    this.attributes = attrs
  }

  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null
  }

  appendChild(child: FakeElement): FakeElement {
    child.parent = this
    this.childNodes.push(child)
    this.children.push(child)
    return child
  }

  remove(): void {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter((c) => c !== this)
    this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this)
    this.parent = null
  }

  removeAttribute(name: string): void {
    this.attributes = this.attributes.filter((a) => a.name !== name)
  }

  cloneDeep(): FakeElement {
    const copy = new FakeElement(
      this.tagName,
      this.attributes.map((a) => ({ ...a }))
    )
    copy.textContent = this.textContent
    copy.className = this.className
    for (const child of this.childNodes) {
      copy.appendChild(child.cloneDeep())
    }
    return copy
  }
}

describe('editor outputs & markdown renderers', () => {
  test('sanitizeFragment terminates cleanly on text/html without infinite-looping on importNode and strips XSS', () => {
    const g = globalThis as Record<string, unknown>
    const prevDoc = g.document
    const prevParser = g.DOMParser

    g.document = {
      createDocumentFragment: () => new FakeElement('#fragment'),
      createElement: (tag: string) => new FakeElement(tag),
      // Real DOM `importNode` clones WITHOUT mutating or removing from source doc!
      importNode: (node: FakeElement) => node.cloneDeep()
    }
    g.DOMParser = class {
      parseFromString(_markup: string, mimeType: string) {
        if (mimeType === 'image/svg+xml') {
          const svg = new FakeElement('svg')
          svg.appendChild(new FakeElement('script'))
          svg.appendChild(
            new FakeElement('rect', [
              { name: 'width', value: '100' },
              { name: 'onclick', value: 'alert(1)' }
            ])
          )
          return { documentElement: svg }
        }
        const body = new FakeElement('body')
        const table = new FakeElement('table')
        table.appendChild(new FakeElement('script'))
        table.appendChild(
          new FakeElement('a', [
            { name: 'href', value: 'javascript:alert(1)' },
            { name: 'onclick', value: 'evil()' }
          ])
        )
        body.appendChild(table)
        return { body }
      }
    }

    try {
      const htmlFrag = sanitizeFragment('<table><script>x</script></table>', 'text/html') as unknown as FakeElement
      assert.equal(htmlFrag.childNodes.length, 1)
      const table = htmlFrag.childNodes[0]
      assert.equal(table.tagName, 'table')
      assert.equal(table.children.length, 1, 'script tag must be stripped')
      assert.equal(table.children[0].attributes.length, 0, 'javascript: href and onclick must be stripped')

      const svgNode = sanitizeFragment('\n  <svg><script/><rect/></svg>', 'image/svg+xml') as unknown as FakeElement
      assert.equal(svgNode.tagName, 'svg')
      assert.equal(svgNode.children.length, 1)
      assert.deepEqual(svgNode.children[0].attributes, [{ name: 'width', value: '100' }])
    } finally {
      g.document = prevDoc
      g.DOMParser = prevParser
    }
  })

  test('renderMarkdown always terminates including fences with spaces and strips unsafe links', () => {
    const md = [
      '# Heading',
      '```ts title="example"',
      'const x = 1;',
      '```',
      '- [x] done',
      '[bad](javascript:alert(1)) [ok](https://bun.sh)'
    ].join('\n')
    const html = renderMarkdown(md)
    assert.ok(html.includes('<h1>Heading</h1>'))
    assert.ok(html.includes('language-ts'))
    assert.ok(!html.includes('javascript:'))
    assert.ok(html.includes('data-external-href="https://bun.sh"'))
  })

  test('ansiToHtml escapes HTML and renders ANSI colors', () => {
    const html = ansiToHtml('\x1b[33m42\x1b[39m <script>')
    assert.ok(html.includes('ansi-fg-33'))
    assert.ok(html.includes('&lt;script&gt;'))
  })
})
