# mdlectern

A native Markdown viewer for macOS with live reload and a workspace sidebar. Built with Tauri and React. No server, no browser tab.

![Reading a document with the workspace tree, tabs and table of contents](docs/screenshots/overview.png)

## Features

**Workspace**
- Open folders or individual files, from the app, the command line, Finder, or by dragging them in.
- Folders are scanned recursively for `.md`, `.mdx` and `.markdown` and grouped into collapsible folders. Expand or collapse everything with one click, or switch to a flat list.
- New, renamed and deleted files trigger a debounced rescan, and the open document reloads in place without losing your scroll position.
- A dot marks files that changed since you last viewed them.
- Pin files, sort by name or last modified, and skip folders such as `node_modules` and `.git`.
- Save a set of folders as a named workspace and reopen it later.
- Tabs, back and forward history (Cmd+[ and Cmd+]), and a quick switcher (Cmd+P).

**Reading**
- GitHub-flavoured Markdown: tables, task lists, footnotes and alerts.
- Syntax-highlighted code blocks with a copy button.
- Math with KaTeX.
- Mermaid diagrams. Click any diagram to enlarge it.
- Table of contents for the open document.
- Toggle between rendered and raw Markdown.
- Relative links open the target document, and relative images load.

![Mermaid diagram enlarged](docs/screenshots/zoom.png)

**Search**
- The filter box matches file paths. Press Enter to search file contents and headings across the whole workspace.

![Searching across the workspace](docs/screenshots/search.png)

**Link insights**
- Backlinks show which documents link to the one you are reading.
- A link health check lists broken file, image and anchor links.

![Backlinks panel](docs/screenshots/backlinks.png)

**Export and files**
- Export to PDF with a choice of theme, page size, orientation, margins, font size and table of contents.
- Reveal a file in Finder, copy its path, or open it in your editor.

![PDF export options](docs/screenshots/pdf.png)

**Settings**
- Font family, font size, line height and content width.
- Show the table of contents, show front matter, or start in raw view when a file opens.
- Make mdlectern the default app for Markdown files.
- Resizable sidebar and table of contents, with your layout remembered.

![Settings](docs/screenshots/settings.png)

The screenshots use sample data, not real documents.

## Run

```sh
pnpm install
pnpm run tauri:dev
```

To load files or folders at startup:

```sh
pnpm run tauri:dev -- ~/notes
```

## Build

```sh
pnpm install
pnpm run tauri:build
```

The app bundle is written to `src-tauri/target/release/bundle/macos/mdlectern.app`.

## How it works

The Rust backend scans the open roots, watches them for changes, and sends updated snapshots to the frontend as Tauri events. The frontend renders Markdown with react-markdown, remark and rehype plugins, shiki and mermaid.
