// Resolves exact syntax-highlighting tokenColors for Orca's active theme.
// Matches the editor frame's live CSS tokens (`--orca-background`, `--orca-primary`, etc.)
// against installed Orca theme plugins under `ORCA_USER_DATA_PATH/plugins` (e.g. Dracula,
// Catppuccin, GitHub, VS Code Default), with curated fallbacks for built-in dark/light themes.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SyntaxThemePalette } from '../shared/protocol.ts'

type ThemeTokenColorRule = {
  name?: string
  scope?: string | string[]
  settings?: {
    foreground?: string
    fontStyle?: string
  }
}

type OrcaThemeJson = {
  base?: 'dark' | 'light'
  tokens?: Record<string, string>
  tokenColors?: ThemeTokenColorRule[]
}

const DEFAULT_DARK_PALETTE: SyntaxThemePalette = {
  themeName: 'Default Dark',
  comment: '#6a9955',
  commentItalic: true,
  keyword: '#c586c0',
  operator: '#d4d4d4',
  string: '#ce9178',
  escape: '#d7ba7d',
  number: '#b5cea8',
  constant: '#569cd6',
  function: '#dcdcaa',
  type: '#4ec9b0',
  property: '#9cdcfe',
  decorator: '#dcdcaa',
  punctuation: '#d4d4d4',
  variable: '#d4d4d4',
  invalid: '#f44747'
}

const DEFAULT_LIGHT_PALETTE: SyntaxThemePalette = {
  themeName: 'Default Light',
  comment: '#008000',
  commentItalic: true,
  keyword: '#af00db',
  operator: '#000000',
  string: '#a31515',
  escape: '#ee0000',
  number: '#098658',
  constant: '#0000ff',
  function: '#795e26',
  type: '#267f99',
  property: '#001080',
  decorator: '#795e26',
  punctuation: '#383a42',
  variable: '#001080',
  invalid: '#cd3131'
}

/** Normalizes CSS color strings (`#abc`, `#AABBCC`, `rgb(40, 42, 54)`) into lowercase `#rrggbb`. */
export function normalizeCssColor(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().toLowerCase()
  const hex6 = /^#([0-9a-f]{6})$/.exec(trimmed)
  if (hex6) return `#${hex6[1]}`
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(trimmed)
  if (hex3) return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`
  const rgb = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/.exec(trimmed)
  if (rgb) {
    const toHex = (n: string) =>
      Math.max(0, Math.min(255, Number.parseInt(n, 10)))
        .toString(16)
        .padStart(2, '0')
    return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`
  }
  return null
}

function ruleScopes(rule: ThemeTokenColorRule): string[] {
  if (Array.isArray(rule.scope)) {
    return rule.scope.map((s) => s.trim().toLowerCase())
  }
  if (typeof rule.scope === 'string') {
    return rule.scope.split(',').map((s) => s.trim().toLowerCase())
  }
  return []
}

function pickScope(
  rules: readonly ThemeTokenColorRule[],
  scopes: readonly string[]
): { foreground?: string; fontStyle?: string } | null {
  // Two-pass search per candidate scope: exact scope match always wins over prefix matches
  // (e.g. exact `punctuation` must beat `punctuation.definition.comment`).
  for (const candidate of scopes) {
    for (const rule of rules) {
      if (!rule.settings?.foreground) continue
      if (ruleScopes(rule).some((scope) => scope === candidate)) {
        return rule.settings
      }
    }
    for (const rule of rules) {
      if (!rule.settings?.foreground) continue
      if (ruleScopes(rule).some((scope) => scope.startsWith(`${candidate}.`))) {
        return rule.settings
      }
    }
  }
  return null
}

/** Converts an Orca theme JSON's `tokenColors` into a flat SyntaxThemePalette. */
export function extractPaletteFromTheme(
  themeName: string,
  theme: OrcaThemeJson,
  fallbackScheme: 'dark' | 'light'
): SyntaxThemePalette {
  const base = (theme.base ?? fallbackScheme) === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  const rules = Array.isArray(theme.tokenColors) ? theme.tokenColors : []
  const fg = normalizeCssColor(theme.tokens?.['--foreground']) ?? base.variable

  const comment = pickScope(rules, ['comment', 'punctuation.definition.comment'])
  const keyword = pickScope(rules, ['keyword', 'storage.type', 'storage.modifier'])
  const operator = pickScope(rules, ['keyword.operator', 'keyword'])
  const str = pickScope(rules, ['string', 'punctuation.definition.string'])
  const escape = pickScope(rules, ['constant.character.escape', 'string.regexp', 'constant'])
  const num = pickScope(rules, ['constant.numeric', 'constant'])
  const constant = pickScope(rules, ['constant', 'support.constant', 'constant.language'])
  const fn = pickScope(rules, ['entity.name.function', 'support.function'])
  const type = pickScope(rules, ['entity.name.type', 'support.type', 'entity.name.class', 'support.class'])
  const prop = pickScope(rules, ['support.type.property-name', 'entity.other.attribute-name', 'variable'])
  const decorator = pickScope(rules, ['meta.decorator', 'entity.name.function.decorator', 'entity.name.function'])
  const punct = pickScope(rules, ['punctuation', 'meta.brace'])
  const variable = pickScope(rules, ['variable', 'support.variable'])
  const invalid = pickScope(rules, ['invalid'])

  return {
    themeName,
    comment: comment?.foreground ?? base.comment,
    commentItalic: comment?.fontStyle ? comment.fontStyle.includes('italic') : base.commentItalic,
    keyword: keyword?.foreground ?? base.keyword,
    operator: operator?.foreground ?? keyword?.foreground ?? base.operator,
    string: str?.foreground ?? base.string,
    escape: escape?.foreground ?? base.escape,
    number: num?.foreground ?? base.number,
    constant: constant?.foreground ?? num?.foreground ?? base.constant,
    function: fn?.foreground ?? base.function,
    type: type?.foreground ?? base.type,
    property: prop?.foreground ?? fg,
    decorator: decorator?.foreground ?? fn?.foreground ?? base.decorator,
    punctuation: punct?.foreground ?? fg,
    variable: variable?.foreground ?? fg,
    invalid: invalid?.foreground ?? base.invalid
  }
}

function resolveOrcaPluginsDir(): string | null {
  const userData =
    process.env.ORCA_USER_DATA_PATH ??
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'orca')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA ?? '', 'orca')
        : path.join(os.homedir(), '.config', 'orca'))
  const pluginsDir = path.join(userData, 'plugins')
  return existsSync(pluginsDir) ? pluginsDir : null
}

type InstalledThemeEntry = {
  title: string
  bg: string | null
  primary: string | null
  card: string | null
  fg: string | null
  base: 'dark' | 'light'
  theme: OrcaThemeJson
}

let cachedThemes: { loadedAt: number; entries: InstalledThemeEntry[] } | null = null
const CACHE_TTL_MS = 10_000

function loadInstalledOrcaThemes(): InstalledThemeEntry[] {
  if (cachedThemes && Date.now() - cachedThemes.loadedAt < CACHE_TTL_MS) {
    return cachedThemes.entries
  }
  const pluginsDir = resolveOrcaPluginsDir()
  if (!pluginsDir) {
    return []
  }

  const entries: InstalledThemeEntry[] = []
  let pluginDirs: string[]
  try {
    pluginDirs = readdirSync(pluginsDir)
  } catch {
    return []
  }

  for (const dirName of pluginDirs) {
    const pluginRoot = path.join(pluginsDir, dirName)
    const currentFile = path.join(pluginRoot, 'current')
    let activeDir = pluginRoot
    if (existsSync(currentFile)) {
      try {
        const rev = readFileSync(currentFile, 'utf8').trim()
        if (rev) activeDir = path.join(pluginRoot, rev)
      } catch {
        continue
      }
    }

    const manifestPath = path.join(activeDir, 'orca-plugin.json')
    if (!existsSync(manifestPath)) continue

    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        contributes?: { themes?: Array<{ id?: string; title?: string; path?: string }> }
      }
      const themes = manifest.contributes?.themes
      if (!Array.isArray(themes) || themes.length === 0) continue

      for (const item of themes) {
        if (!item?.path) continue
        const themeFile = path.join(activeDir, item.path)
        if (!existsSync(themeFile)) continue
        try {
          const parsed = JSON.parse(readFileSync(themeFile, 'utf8')) as OrcaThemeJson
          entries.push({
            title: item.title ?? item.id ?? dirName,
            bg: normalizeCssColor(parsed.tokens?.['--background']),
            primary: normalizeCssColor(parsed.tokens?.['--primary']),
            card: normalizeCssColor(parsed.tokens?.['--card']),
            fg: normalizeCssColor(parsed.tokens?.['--foreground']),
            base: parsed.base === 'light' ? 'light' : 'dark',
            theme: parsed
          })
        } catch {
          // Skip malformed theme JSON.
        }
      }
    } catch {
      // Skip non-theme or unreadable manifests.
    }
  }

  cachedThemes = { loadedAt: Date.now(), entries }
  return entries
}

/**
 * Matches the active editor's injected `--orca-*` tokens against installed Orca theme plugins
 * and returns exact `tokenColors` for syntax highlighting.
 */
export function resolveActiveSyntaxTheme(input: {
  colorScheme: 'dark' | 'light'
  background?: string
  primary?: string
  card?: string
  foreground?: string
}): SyntaxThemePalette {
  const bg = normalizeCssColor(input.background)
  const primary = normalizeCssColor(input.primary)
  const card = normalizeCssColor(input.card)
  const fg = normalizeCssColor(input.foreground)

  const installed = loadInstalledOrcaThemes()
  let best: { score: number; entry: InstalledThemeEntry } | null = null

  for (const entry of installed) {
    if (entry.base !== input.colorScheme) continue
    let score = 0
    if (bg && entry.bg === bg) score += 4
    if (primary && entry.primary === primary) score += 4
    if (card && entry.card === card) score += 2
    if (fg && entry.fg === fg) score += 1
    // Require strong match (at least background + primary, or background + card + foreground)
    if (score >= 6 && (!best || score > best.score)) {
      best = { score, entry }
    }
  }

  if (best) {
    return extractPaletteFromTheme(best.entry.title, best.entry.theme, input.colorScheme)
  }

  const fallback = input.colorScheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  return {
    ...fallback,
    ...(fg ? { variable: fg, punctuation: fg } : {})
  }
}
