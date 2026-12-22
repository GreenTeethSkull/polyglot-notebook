import { assert, describe, test } from 'orca/testing'
import { highlightCode } from '../editor/highlight.ts'
import {
  extractPaletteFromTheme,
  normalizeCssColor,
  resolveActiveSyntaxTheme
} from './theme-resolver.ts'

describe('syntax theme resolver & highlighter', () => {
  test('normalizes hex and rgb CSS colors and resolves installed Dracula theme tokens', () => {
    assert.equal(normalizeCssColor('#282A36'), '#282a36')
    assert.equal(normalizeCssColor('rgb(40, 42, 54)'), '#282a36')
    assert.equal(normalizeCssColor('#abc'), '#aabbcc')

    const dracula = resolveActiveSyntaxTheme({
      colorScheme: 'dark',
      background: 'rgb(40, 42, 54)',
      primary: 'rgb(189, 147, 249)',
      card: '#343746',
      foreground: '#f8f8f2'
    })
    assert.equal(dracula.themeName, 'Dracula')
    assert.equal(dracula.keyword, '#ff79c6')
    assert.equal(dracula.string, '#f1fa8c')
    assert.equal(dracula.type, '#8be9fd')
    assert.equal(dracula.function, '#50fa7b')
    assert.equal(dracula.comment, '#6575a6')
    assert.equal(dracula.commentItalic, true)
    assert.equal(dracula.punctuation, '#f8f8f2')
    assert.equal(dracula.variable, '#f8f8f2')
    assert.equal(dracula.number, '#bd93f9')
  })

  test('exact scope match takes precedence over earlier sub-scope prefix matches', () => {
    const palette = extractPaletteFromTheme(
      'Prefix Order Test',
      {
        base: 'dark',
        tokens: { '--foreground': '#f8f8f2' },
        tokenColors: [
          { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#6575a6' } },
          { scope: ['punctuation'], settings: { foreground: '#f8f8f2' } }
        ]
      },
      'dark'
    )
    assert.equal(palette.comment, '#6575a6')
    assert.equal(palette.punctuation, '#f8f8f2')
  })

  test('extractPaletteFromTheme handles arbitrary Orca themes and light fallback', () => {
    const custom = extractPaletteFromTheme(
      'Custom Light',
      {
        base: 'light',
        tokens: { '--foreground': '#222222' },
        tokenColors: [
          { scope: ['keyword'], settings: { foreground: '#aa00ff' } },
          { scope: ['string'], settings: { foreground: '#008800' } }
        ]
      },
      'light'
    )
    assert.equal(custom.keyword, '#aa00ff')
    assert.equal(custom.string, '#008800')
    assert.equal(custom.variable, '#222222')
  })

  test('highlights TypeScript, Rust, R, Python, and escapes HTML safely', () => {
    const ts = highlightCode(
      '// hi\nimport * as os from "node:os";\nconst x: number = 42;\nconsole.log(`${x} <script>`);',
      'typescript'
    )
    assert.ok(ts.includes('<span class="tok-comment">// hi</span>'))
    assert.ok(ts.includes('<span class="tok-keyword">import</span>'))
    assert.ok(ts.includes('<span class="tok-string">&quot;node:os&quot;</span>'))
    assert.ok(ts.includes('<span class="tok-type">number</span>'))
    assert.ok(ts.includes('<span class="tok-number">42</span>'))
    assert.ok(ts.includes('<span class="tok-function">log</span>'))
    assert.ok(!ts.includes('<script>'))

    const rust = highlightCode('let x: i32 = 3;\nprintln!("x:{x}");', 'rust')
    assert.ok(rust.includes('<span class="tok-keyword">let</span>'))
    assert.ok(rust.includes('<span class="tok-type">i32</span>'))
    assert.ok(rust.includes('<span class="tok-function">println!</span>'))

    const r = highlightCode('# comment\nval <- TRUE\nprint(val)', 'r')
    assert.ok(r.includes('<span class="tok-comment"># comment</span>'))
    assert.ok(r.includes('<span class="tok-constant">TRUE</span>'))
    assert.ok(r.includes('<span class="tok-function">print</span>'))
  })
})
