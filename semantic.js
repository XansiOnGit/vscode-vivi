// semantic.js: colors stdlib symbols using whatever is actually in the lib dir.
'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { resolveLibDir, buildIndex, scanSymbols, analyze } = require('./libscan');

const TOKEN_TYPES = [
  'viviFunction', 'viviMethod', 'viviConstant', 'viviVariable',
  'viviType', 'viviNamespace', 'viviModule',
];
const legend = new vscode.SemanticTokensLegend(TOKEN_TYPES, []);

function activateSemantic(context) {
  const out = vscode.window.createOutputChannel('Vivi');
  const changed = new vscode.EventEmitter();
  const diags = vscode.languages.createDiagnosticCollection('vivi');
  const state = { index: null, source: null, watcher: null, timer: null };
  const extraCache = new Map(); // file -> { mtime, mod }

  const cfg = () => vscode.workspace.getConfiguration('vivi');

  function watch(dir) {
    if (state.watcher) { state.watcher.dispose(); state.watcher = null; }
    if (!dir) return;
    try {
      const w = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(dir), '**/*.vivi')
      );
      const schedule = () => {
        clearTimeout(state.timer);
        state.timer = setTimeout(reload, 300);
      };
      w.onDidChange(schedule);
      w.onDidCreate(schedule);
      w.onDidDelete(schedule);
      state.watcher = w;
    } catch (e) {
      out.appendLine(`Could not watch ${dir}: ${e.message}`);
    }
  }

  function reload() {
    const c = cfg();
    const found = resolveLibDir({
      libPath: c.get('libPath') || '',
      binaryPath: c.get('binaryPath') || '',
      workspaceRoots: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
    });
    if (!found) {
      state.index = null;
      state.source = null;
      watch(null);
      out.appendLine('Vivi lib not found (tried vivi.libPath, VIVI_HOME, the `vivi` binary, workspace ./lib). ' +
        'Falling back to the static grammar. Set "vivi.libPath" to fix this.');
    } else {
      state.index = buildIndex(found.dir);
      state.source = found.source;
      let n = 0;
      for (const m of state.index.modules.values()) n += m.symbols.size;
      out.appendLine(`Vivi lib: ${found.dir} [${found.source}] -> ${state.index.modules.size} modules, ${n} symbols`);
      watch(found.dir);
    }
    changed.fire();
    for (const d of vscode.workspace.textDocuments) updateDiagnostics(d);
  }

  // Modules that are not in the stdlib, e.g. "vvtoml/vvtoml" -> <workspace>/vvtoml/vvtoml.vivi
  function loadExtra(name, doc) {
    if (!name || name.includes('..') || path.isAbsolute(name)) return null;
    const roots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    if (doc.uri.scheme === 'file') roots.unshift(path.dirname(doc.uri.fsPath));
    for (const r of roots) {
      const f = path.join(r, name + '.vivi');
      try {
        const st = fs.statSync(f);
        if (!st.isFile()) continue;
        const c = extraCache.get(f);
        if (c && c.mtime === st.mtimeMs) return c.mod;
        const { symbols, imports } = scanSymbols(fs.readFileSync(f, 'utf8'));
        const map = new Map();
        for (const sym of symbols) if (!map.has(sym.name)) map.set(sym.name, sym);
        const mod = { id: name, file: f, symbols: map, imports };
        extraCache.set(f, { mtime: st.mtimeMs, mod });
        return mod;
      } catch { /* try next root */ }
    }
    return null;
  }

  function run(doc) {
    return analyze(doc.getText(), state.index, {
      requireImport: cfg().get('requireImport', false),
      resolveExtra: (name) => loadExtra(name, doc),
      selfFile: doc.uri.scheme === 'file' ? doc.uri.fsPath : null,
    });
  }

  function updateDiagnostics(doc) {
    if (doc.languageId !== 'vivi') return;
    if (!state.index || state.index.modules.size === 0) { diags.delete(doc.uri); return; }
    const { unknownImports, missingImports } = run(doc);
    const out = [];
    const range = (a, b) => new vscode.Range(doc.positionAt(a), doc.positionAt(b));

    for (const imp of unknownImports) {
      const d = new vscode.Diagnostic(
        range(imp.start, imp.end),
        `Unknown module ${JSON.stringify(imp.module)}. Not found in the stdlib (${state.index.dir}) or the workspace. ` +
          'Module paths are lowercase, like "core/strings".',
        vscode.DiagnosticSeverity.Warning
      );
      d.source = 'vivi';
      d.code = 'unknown-module';
      out.push(d);
    }

    if (cfg().get('warnMissingImports', true)) {
      for (const u of missingImports) {
        const d = new vscode.Diagnostic(
          range(u.start, u.end),
          `"${u.name}" requires ${JSON.stringify(u.module)} to be imported. Add #import ${JSON.stringify(u.module)} to use it.`,
          vscode.DiagnosticSeverity.Warning
        );
        d.source = 'vivi';
        d.code = 'missing-import';
        out.push(d);
      }
    }
    diags.set(doc.uri, out);
  }

  const provider = {
    onDidChangeSemanticTokens: changed.event,
    provideDocumentSemanticTokens(doc) {
      const b = new vscode.SemanticTokensBuilder(legend);
      if (!state.index) return b.build();
      const { tokens } = run(doc);
      for (const t of tokens) {
        const p = doc.positionAt(t.start);
        b.push(p.line, p.character, t.end - t.start, TOKEN_TYPES.indexOf(t.type), 0);
      }
      return b.build();
    },
  };

  context.subscriptions.push(
    out, changed, diags,
    { dispose() { if (state.watcher) state.watcher.dispose(); clearTimeout(state.timer); } },
    vscode.languages.registerDocumentSemanticTokensProvider({ language: 'vivi' }, provider, legend),
    vscode.commands.registerCommand('vivi.reloadLib', () => {
      reload();
      vscode.window.showInformationMessage(
        state.index
          ? `Vivi: scanned ${state.index.modules.size} modules from ${state.index.dir}`
          : 'Vivi: could not find the standard library. Set "vivi.libPath".'
      );
    }),
    vscode.workspace.onDidOpenTextDocument(updateDiagnostics),
    vscode.workspace.onDidChangeTextDocument((e) => updateDiagnostics(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => diags.delete(d.uri)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('vivi')) reload();
    })
  );

  reload();
  return { getIndex: () => state.index };
}

module.exports = { activateSemantic };