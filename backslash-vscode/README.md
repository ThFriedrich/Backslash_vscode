# Backslash Sync

A minimal VS Code extension to edit LaTeX locally and drive a self-hosted
[Backslash](https://github.com/Manan-Santoki/Backslash) server through its REST API:
**push files → compile on the server → pull the PDF**.

Pairs well with the `james-yu.latex-workshop` extension for local editing and
PDF preview.

## Setup

1. In the Backslash web UI, create a project and generate an API key
   (**Dashboard → Developer Settings**). Keys start with `bs_`.
2. In VS Code: run **Backslash: Set API Key** and paste the key
   (stored securely in VS Code SecretStorage — never in settings or files).
3. Set `backslash.serverUrl` if needed:
   - `http://10.130.2.71:3000` (campus LAN — default)
   - `http://localhost:3000` (if VS Code runs on the server itself)
4. Run **Backslash: Select Project** to link a project to the current workspace.

## Commands

| Command | What it does |
| --- | --- |
| `Backslash: Set API Key` | Store the API key securely |
| `Backslash: Clear API Key` | Remove the stored key |
| `Backslash: Select Project` | Pick a project (writes `backslash.projectId`) |
| `Backslash: Push & Compile` | Upload workspace files, compile, open PDF |
| `Backslash: Compile (server)` | Compile without re-uploading |
| `Backslash: Pull PDF` | Download the latest PDF to `out/output.pdf` |
| `Backslash: Show Build Logs` | Open the Backslash output channel |
| `Backslash: Refresh File Tree` | Reload the files stored on the server |

Click the **Backslash** status-bar item to run Push & Compile.

The **Backslash Files** explorer view lists remote files. Opening a remote file
downloads it into the workspace; deleting a remote file removes it from the
server. Uploading a local file from the explorer context menu updates that path
on the server.

## Settings

- `backslash.serverUrl` — server base URL
- `backslash.projectId` — linked project (set via Select Project, workspace-scoped)
- `backslash.engine` — `auto` | `pdflatex` | `xelatex` | `lualatex` | `latex`
- `backslash.pushInclude` / `backslash.pushExclude` — file globs to push
- `backslash.openPdfAfterCompile` — auto-open the PDF on success

## Install

Requires VS Code 1.85+ (Node 18+ extension host, for global `fetch`/`FormData`).

**Run from source:** open this folder in VS Code and press `F5`.

**Package + install:**

```bash
npm install -g @vscode/vsce
vsce package
code --install-extension backslash-vscode-0.1.0.vsix
```

## How it works

- Files are pushed via `POST /api/v1/projects/:id/files/upload` (multipart,
  upserts by path).
- Compile is triggered with `POST /api/v1/projects/:id/compile`, then the
  extension polls `GET /api/v1/projects/:id/builds` until the build reaches
  `success` / `error` / `timeout` / `canceled`.
- On success it downloads `GET /api/v1/projects/:id/pdf` to `out/output.pdf`.
