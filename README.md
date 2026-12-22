# Polyglot Notebook for Orca

A multi-kernel Jupyter notebook editor (`.ipynb` and `.bun.ipynb`) for [Orca](https://onorca.dev) supporting **Bun (JS/TS)**, **Node.js kernels**, **Rust (`evcxr_jupyter`)**, and **R (`IRkernel`)** — with **zero native C++ addons**, **zero Python dependency**, and **live syntax highlighting synced to your active Orca theme**.

![Polyglot Notebook running TypeScript on Bun](assets/screenshot-bun.png)

![Polyglot Notebook running Rust via evcxr_jupyter](assets/screenshot-rust.png)

## Supported Kernels

- **JS / TypeScript — Built-in Persistent Bun Engine:** Runs directly on your local `bun` binary (works even on machines with **no Node.js and no Python** installed). Supports native TypeScript without a build step, persistent top-level `let`/`const`/`function`/`class`/`import` state across cells, top-level `await`, workspace-relative imports, `console.table()`, `Symbol.for('Jupyter.display')`, and `display.{html,table,markdown,svg,json,image,text,raw,clear}()`.
- **JS / TypeScript — Node.js Jupyter Kernels:** Auto-discovers local Node.js kernelspecs such as `tslab` and `jslab`.
- **Rust (`evcxr_jupyter`):** Speaks Jupyter Wire Protocol v5.3 over a **pure-TypeScript ZMTP 3.0** implementation (`node:net` + `node:crypto`), including `interrupt_mode: "message"` on the `control` channel.
- **R (`IRkernel`) & standard local Jupyter kernelspecs:** Auto-discovered from standard Jupyter kernel paths (`~/Library/Jupyter/kernels`, `~/.local/share/jupyter/kernels`, `/opt/homebrew/share/jupyter/kernels`, `%APPDATA%\jupyter\kernels`).

## Features

- **Active Orca Theme Sync:** Automatically detects your active Orca theme (Dracula, Catppuccin, GitHub, VS Code Default, etc.) and applies its exact `tokenColors` to code cells, Markdown fenced code blocks, checkboxes, and ANSI outputs — updating live when you switch themes.
- **Native `nbformat 4` with 3-Way Cell Merge:** Cell-ID-based 3-way merge ensures external edits by Orca coding agents and your interactive notebook changes don't overwrite each other.
- **Rich Sanitized Outputs:** Live streaming `stdout`/`stderr` with ANSI colors, XSS-sanitized HTML tables and SVGs, PNG/JPEG/WebP images, JSON, Markdown, and error tracebacks.
- **Resident Kernel Sessions:** Status bar indicator keeps active kernels warm across tab switches and reports live session state (`Notebook: idle`, `Bun: running`, etc.).
- **First-Class File Support:** `.ipynb` appears in Orca's editor view toggle alongside Orca's built-in viewer; `.bun.ipynb` opens in Polyglot Notebook by default and is available from Orca's `+` new-file menu.

## Installation

### From Orca Community Plugins

1. Open **Settings → Plugins** in Orca (ensure **Orca Community Plugins** is enabled).
2. Search for **Polyglot Notebook** and click **Install**.
3. Review and approve the requested capabilities (`workspace:read`, `settings:own`, `storage:own`).

### Via Orca CLI

```fish
# From Orca Community Plugins catalog
orca plugin install GreenTeethSkull.polyglot-notebook

# Or directly from GitHub
orca plugin install GreenTeethSkull/polyglot-notebook
```

## Keyboard Shortcuts

- `Shift+Enter` — Run current cell and advance to the next cell (or append a new code cell)
- `Cmd/Ctrl+Enter` — Run current cell in place
- `Alt+Enter` — Run current cell and insert a new code cell below
- `Tab` — Insert 2 spaces
- Double-click a Markdown cell (or press `Enter` when selected) — Edit Markdown source (`Shift+Enter` to render)

## Local Development & Verification

```fish
bunx --bun tsc -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --json
```

## License

[MIT](LICENSE)
