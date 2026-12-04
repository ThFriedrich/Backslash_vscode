const vscode = require("vscode");
const path = require("path");

const SECRET_KEY = "backslash.apiKey";
const TERMINAL_STATES = ["success", "error", "timeout", "canceled"];

let output;
let statusBar;

function cfg(resource) {
  const c = vscode.workspace.getConfiguration("backslash", resource);
  return {
    serverUrl: (c.get("serverUrl") || "http://10.130.2.71:3000").replace(/\/+$/, ""),
    projectId: (c.get("projectId") || "").trim(),
    engine: c.get("engine") || "auto",
    include: c.get("pushInclude") || "**/*.{tex,bib,cls,sty}",
    exclude: c.get("pushExclude") || "**/{node_modules,.git,out,.vscode}/**",
    openPdf: c.get("openPdfAfterCompile") !== false,
  };
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) {
    throw new Error("Open a folder to use Backslash.");
  }
  return folders[0].uri;
}

function setStatus(text, tooltip) {
  if (!statusBar) return;
  statusBar.text = text;
  statusBar.tooltip = tooltip || "Backslash: click to Push & Compile";
  statusBar.show();
}

// ─── Auth ────────────────────────────────────────────────────────────

async function setApiKey(context) {
  const key = await vscode.window.showInputBox({
    prompt: "Enter your Backslash API key (Dashboard → Developer Settings)",
    password: true,
    ignoreFocusOut: true,
    placeHolder: "bs_...",
    validateInput: (v) =>
      v && v.trim().startsWith("bs_") ? undefined : "Key must start with 'bs_'",
  });
  if (!key) return undefined;
  await context.secrets.store(SECRET_KEY, key.trim());
  vscode.window.showInformationMessage("Backslash API key saved.");
  return key.trim();
}

async function requireKey(context) {
  let key = await context.secrets.get(SECRET_KEY);
  if (!key) key = await setApiKey(context);
  if (!key) throw new Error("No API key set.");
  return key;
}

function requireProject() {
  const { projectId } = cfg();
  if (!projectId) {
    throw new Error('No project linked. Run "Backslash: Select Project".');
  }
  return projectId;
}

// ─── HTTP ────────────────────────────────────────────────────────────

async function api(context, method, endpoint, opts = {}) {
  const { serverUrl } = cfg();
  const key = await requireKey(context);
  const res = await fetch(serverUrl + endpoint, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(opts.headers || {}) },
    body: opts.body,
  });
  if (opts.raw) return res;
  const text = await res.text();
  let json = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  if (!res.ok) {
    throw new Error((json && (json.message || json.error)) || `HTTP ${res.status}`);
  }
  return json;
}

// ─── Operations ──────────────────────────────────────────────────────

async function selectProject(context) {
  const data = await api(context, "GET", "/api/v1/projects");
  const projects = data.projects || [];
  if (!projects.length) {
    vscode.window.showWarningMessage(
      "No Backslash projects found. Create one in the web UI first."
    );
    return;
  }
  const pick = await vscode.window.showQuickPick(
    projects.map((p) => ({
      label: p.name || "(unnamed)",
      description: p.id,
      detail: `main: ${p.mainFile || "?"} · last build: ${p.lastBuildStatus || "n/a"}`,
    })),
    { placeHolder: "Link a Backslash project to this workspace" }
  );
  if (!pick) return;
  await vscode.workspace
    .getConfiguration("backslash")
    .update("projectId", pick.description, vscode.ConfigurationTarget.Workspace);
  vscode.window.showInformationMessage(`Linked to Backslash project "${pick.label}".`);
  setStatus(`$(rocket) Backslash: ${pick.label}`);
}

async function pushFiles(context) {
  const projectId = requireProject();
  const { include, exclude } = cfg();
  const root = workspaceRoot();
  const uris = await vscode.workspace.findFiles(include, exclude);
  if (!uris.length) throw new Error("No matching files to push.");

  const form = new FormData();
  for (const uri of uris) {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const rel = path
      .relative(root.fsPath, uri.fsPath)
      .split(path.sep)
      .join("/");
    form.append("files", new Blob([bytes]), rel);
    form.append("paths", rel);
  }
  await api(context, "POST", `/api/v1/projects/${projectId}/files/upload`, {
    body: form,
  });
  output.appendLine(`Pushed ${uris.length} file(s).`);
  return uris.length;
}

async function compile(context) {
  const projectId = requireProject();
  const { engine } = cfg();
  const data = await api(context, "POST", `/api/v1/projects/${projectId}/compile`, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ engine }),
  });
  output.appendLine(`Queued build ${data.buildId || "(unknown id)"} (engine: ${engine}).`);
  return data.buildId;
}

async function pollBuild(context) {
  const projectId = requireProject();
  const start = Date.now();
  const timeoutMs = 180000;
  while (Date.now() - start < timeoutMs) {
    const data = await api(context, "GET", `/api/v1/projects/${projectId}/builds`);
    const status = data.build && data.build.status;
    if (TERMINAL_STATES.includes(status)) return data;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("Timed out waiting for the compile result.");
}

async function pullPdf(context, silent) {
  const projectId = requireProject();
  const res = await api(context, "GET", `/api/v1/projects/${projectId}/pdf`, {
    raw: true,
  });
  if (res.status === 404) {
    if (!silent) vscode.window.showWarningMessage("No PDF yet — compile first.");
    return undefined;
  }
  if (!res.ok) throw new Error(`PDF download failed: HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const root = workspaceRoot();
  const outDir = vscode.Uri.joinPath(root, "out");
  await vscode.workspace.fs.createDirectory(outDir);
  const outUri = vscode.Uri.joinPath(outDir, "output.pdf");
  await vscode.workspace.fs.writeFile(outUri, buf);
  output.appendLine(`Saved PDF → ${outUri.fsPath}`);
  return outUri;
}

async function openPdf(uri) {
  try {
    await vscode.commands.executeCommand("vscode.open", uri, {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: true,
    });
  } catch {
    vscode.window.showInformationMessage(`PDF saved to ${uri.fsPath}`);
  }
}

function showBuildLogs(result) {
  output.clear();
  const build = (result && result.build) || {};
  output.appendLine(`Build status: ${build.status || "unknown"}`);
  if (build.log || build.logs) {
    output.appendLine("── Log ──");
    output.appendLine(build.log || build.logs);
  }
  const errors = (result && result.errors) || [];
  if (errors.length) {
    output.appendLine("── Errors ──");
    for (const e of errors) {
      const where = e.file ? `${e.file}:${e.line || "?"}` : "";
      output.appendLine(`${where} ${e.message || JSON.stringify(e)}`.trim());
    }
  }
  output.show(true);
}

// ─── File Tree ───────────────────────────────────────────────────────

function formatSize(bytes) {
  if (bytes == null) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

class BackslashFileItem extends vscode.TreeItem {
  constructor(label, remotePath, remoteFileId, isDirectory, size) {
    super(
      label,
      isDirectory
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    this.remotePath = remotePath;
    this.remoteFileId = remoteFileId;
    this.isDirectory = isDirectory;
    this.contextValue = isDirectory ? "folder" : "file";
    if (!isDirectory) {
      this.command = {
        command: "backslash.openRemoteFile",
        title: "Open",
        arguments: [this],
      };
      const sz = formatSize(size);
      if (sz) this.description = sz;
      this.iconPath = new vscode.ThemeIcon("file");
    } else {
      this.iconPath = new vscode.ThemeIcon("folder");
    }
  }
}

class BackslashFileTreeProvider {
  constructor(context) {
    this._context = context;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this._cache = null;
  }

  refresh() {
    this._cache = null;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  async getChildren(element) {
    const { projectId } = cfg();
    if (!projectId) {
      return [
        Object.assign(
          new vscode.TreeItem('No project linked — run "Backslash: Select Project"'),
          { contextValue: "message" }
        ),
      ];
    }

    if (!this._cache) {
      try {
        const data = await api(this._context, "GET", `/api/v1/projects/${projectId}/files`);
        const raw = data.files || data.entries || data || [];
        if (!Array.isArray(raw)) {
          throw new Error("Server returned an invalid file list.");
        }
        this._cache = raw.map((f) => (typeof f === "string" ? { path: f } : f));
      } catch (e) {
        output.appendLine("File tree error: " + e.message);
        return [
          Object.assign(new vscode.TreeItem(`Error: ${e.message}`), {
            contextValue: "message",
          }),
        ];
      }
    }

    const prefix = element ? element.remotePath + "/" : "";
    const children = new Map();

    for (const f of this._cache) {
      if (!f.path.startsWith(prefix)) continue;
      const rest = f.path.slice(prefix.length);
      if (!rest) continue;
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        children.set(rest, {
          isDir: Boolean(f.isDirectory),
          remotePath: f.path,
          remoteFileId: f.id,
          size: f.sizeBytes,
        });
      } else {
        const folderName = rest.slice(0, slashIdx);
        if (!children.has(folderName)) {
          children.set(folderName, { isDir: true, remotePath: prefix + folderName });
        }
      }
    }

    return [...children.entries()]
      .sort(([a, av], [b, bv]) => {
        if (av.isDir !== bv.isDir) return av.isDir ? -1 : 1;
        return a.localeCompare(b);
      })
      .map(
        ([name, info]) =>
          new BackslashFileItem(
            name,
            info.remotePath,
            info.remoteFileId,
            info.isDir,
            info.size
          )
      );
  }
}

async function openRemoteFile(context, item) {
  const projectId = requireProject();
  if (!item.remoteFileId) {
    throw new Error(`No server file ID available for "${item.remotePath}". Refresh and retry.`);
  }
  const data = await api(
    context,
    "GET",
    `/api/v1/projects/${projectId}/files/${encodeURIComponent(item.remoteFileId)}`
  );
  if (typeof data.content !== "string") {
    throw new Error(`Server returned invalid content for "${item.remotePath}".`);
  }
  const buf =
    data.encoding === "base64"
      ? Buffer.from(data.content, "base64")
      : Buffer.from(data.content, "utf8");
  const root = workspaceRoot();
  const localUri = vscode.Uri.joinPath(root, ...item.remotePath.split("/"));
  const parts = item.remotePath.split("/");
  if (parts.length > 1) {
    const parentUri = vscode.Uri.joinPath(root, ...parts.slice(0, -1));
    await vscode.workspace.fs.createDirectory(parentUri);
  }
  await vscode.workspace.fs.writeFile(localUri, buf);
  await vscode.window.showTextDocument(localUri, { preview: true });
  output.appendLine(`Opened remote file: ${item.remotePath}`);
}

async function deleteRemoteFile(context, treeProvider, item) {
  const projectId = requireProject();
  if (!item.remoteFileId) {
    throw new Error(`No server file ID available for "${item.remotePath}". Refresh and retry.`);
  }
  const answer = await vscode.window.showWarningMessage(
    `Delete "${item.remotePath}" on the Backslash server?`,
    { modal: true },
    "Delete"
  );
  if (answer !== "Delete") return;
  await api(
    context,
    "DELETE",
    `/api/v1/projects/${projectId}/files/${encodeURIComponent(item.remoteFileId)}`
  );
  vscode.window.showInformationMessage(`Deleted "${item.remotePath}" from server.`);
  output.appendLine(`Deleted remote file: ${item.remotePath}`);
  treeProvider.refresh();
}

async function uploadLocalFile(context, treeProvider, fileUri) {
  const projectId = requireProject();
  const root = workspaceRoot();
  const rel = path.relative(root.fsPath, fileUri.fsPath).split(path.sep).join("/");
  const bytes = await vscode.workspace.fs.readFile(fileUri);
  const form = new FormData();
  form.append("files", new Blob([bytes]), rel);
  form.append("paths", rel);
  await api(context, "POST", `/api/v1/projects/${projectId}/files/upload`, { body: form });
  vscode.window.showInformationMessage(`Uploaded "${rel}" to server.`);
  output.appendLine(`Uploaded local file: ${rel}`);
  treeProvider.refresh();
}

// ─── Command wrappers ────────────────────────────────────────────────

function guard(fn) {
  return async () => {
    try {
      await fn();
    } catch (e) {
      output.appendLine("Error: " + (e && e.message ? e.message : String(e)));
      vscode.window.showErrorMessage("Backslash: " + (e && e.message ? e.message : e));
    }
  };
}

function runPushAndCompile(context, doPush) {
  return () =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Backslash", cancellable: false },
      async (progress) => {
        try {
          if (doPush) {
            progress.report({ message: "Pushing files…" });
            await pushFiles(context);
          }
          progress.report({ message: "Compiling on server…" });
          await compile(context);
          const result = await pollBuild(context);
          const status = result.build.status;
          if (status === "success") {
            setStatus("$(check) Backslash: success");
            if (cfg().openPdf) {
              progress.report({ message: "Fetching PDF…" });
              const uri = await pullPdf(context, true);
              if (uri) await openPdf(uri);
            }
            vscode.window.showInformationMessage("Backslash compile succeeded.");
          } else {
            setStatus(`$(error) Backslash: ${status}`);
            showBuildLogs(result);
            vscode.window.showErrorMessage(
              `Backslash compile ${status}. See "Backslash" output.`
            );
          }
        } catch (e) {
          setStatus("$(error) Backslash");
          output.appendLine("Error: " + (e && e.message ? e.message : String(e)));
          vscode.window.showErrorMessage("Backslash: " + (e && e.message ? e.message : e));
        }
      }
    );
}

// ─── Activation ──────────────────────────────────────────────────────

function activate(context) {
  output = vscode.window.createOutputChannel("Backslash");

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  statusBar.command = "backslash.pushAndCompile";
  const { projectId } = cfg();
  setStatus(projectId ? "$(rocket) Backslash" : "$(rocket) Backslash: link project");

  const treeProvider = new BackslashFileTreeProvider(context);
  const treeView = vscode.window.createTreeView("backslashFiles", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  // Refresh tree when the active project changes
  vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("backslash.projectId")) treeProvider.refresh();
  });

  context.subscriptions.push(
    output,
    statusBar,
    treeView,
    vscode.commands.registerCommand("backslash.setApiKey", guard(() => setApiKey(context))),
    vscode.commands.registerCommand(
      "backslash.clearApiKey",
      guard(async () => {
        await context.secrets.delete(SECRET_KEY);
        vscode.window.showInformationMessage("Backslash API key cleared.");
      })
    ),
    vscode.commands.registerCommand(
      "backslash.selectProject",
      guard(() => selectProject(context))
    ),
    vscode.commands.registerCommand(
      "backslash.pushAndCompile",
      runPushAndCompile(context, true)
    ),
    vscode.commands.registerCommand(
      "backslash.compile",
      runPushAndCompile(context, false)
    ),
    vscode.commands.registerCommand(
      "backslash.pullPdf",
      guard(async () => {
        const uri = await pullPdf(context, false);
        if (uri) await openPdf(uri);
      })
    ),
    vscode.commands.registerCommand("backslash.showLogs", () => output.show(true)),
    vscode.commands.registerCommand("backslash.refreshFileTree", () => treeProvider.refresh()),
    vscode.commands.registerCommand("backslash.openRemoteFile", (item) =>
      guard(() => openRemoteFile(context, item))()
    ),
    vscode.commands.registerCommand("backslash.deleteRemoteFile", (item) =>
      guard(() => deleteRemoteFile(context, treeProvider, item))()
    ),
    vscode.commands.registerCommand("backslash.uploadLocalFile", (fileUri) =>
      guard(() => uploadLocalFile(context, treeProvider, fileUri))()
    )
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
