// libscan.js: finds the Vivi stdlib, reads it, and works out what to color.
// Deliberately free of any `vscode` import so it can be tested with plain node.
'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Locating the lib directory (mirrors default_lib_dir() in the C++ runtime)
// ---------------------------------------------------------------------------

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function hasViviFiles(dir) {
  // Cheap sanity check so we never mistake /usr/lib for the vivi lib.
  try {
    if (fs.readdirSync(dir).some((f) => f.endsWith('.vivi'))) return true;
    const core = path.join(dir, 'core');
    return isDir(core) && fs.readdirSync(core).some((f) => f.endsWith('.vivi'));
  } catch { return false; }
}

function findOnPath(name) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const e of exts) {
      const c = path.join(dir, name + e);
      if (isFile(c)) return c;
    }
  }
  return null;
}

// Nix wrappers are often tiny shell scripts that `export VIVI_HOME=...`.
function wrapperHome(exe) {
  try {
    const fd = fs.openSync(exe, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.toString('latin1', 0, n);
    if (!head.startsWith('#!')) return null; // never parse the real binary
    const m = /VIVI_HOME\s*=\s*['"]?(\/[^'"\s]+)/.exec(head);
    return m ? m[1] : null;
  } catch { return null; }
}

function libUnder(root) {
  for (const c of [path.join(root, 'lib', 'vivi'), path.join(root, 'lib')]) {
    if (hasViviFiles(c)) return c;
  }
  return null;
}

/**
 * opts: { libPath?, binaryPath?, workspaceRoots?: string[] }
 * returns { dir, source } or null
 */
function resolveLibDir(opts = {}) {
  // 1. explicit setting
  if (opts.libPath && isDir(opts.libPath)) return { dir: opts.libPath, source: 'vivi.libPath setting' };

  // 2. VIVI_HOME
  if (process.env.VIVI_HOME) {
    const d = libUnder(process.env.VIVI_HOME);
    if (d) return { dir: d, source: 'VIVI_HOME' };
  }

  // 3. the binary: realpath it, then <root>/lib/vivi or <root>/lib
  const bin = opts.binaryPath || findOnPath('vivi');
  if (bin) {
    let exe = bin;
    try { exe = fs.realpathSync(bin); } catch { /* keep as is */ }
    const wh = wrapperHome(exe) || wrapperHome(bin);
    if (wh) {
      const d = libUnder(wh);
      if (d) return { dir: d, source: `wrapper script VIVI_HOME (${bin})` };
    }
    const d = libUnder(path.dirname(path.dirname(exe)));
    if (d) return { dir: d, source: `binary (${exe})` };
  }

  // 4. workspace (working inside the vivi repo itself)
  for (const root of opts.workspaceRoots || []) {
    const d = libUnder(root);
    if (d) return { dir: d, source: `workspace (${root})` };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lexer: just enough Vivi to find declarations safely.
// Skips comments, strings (incl. {interpolation}), runes and numbers so that
// braces/identifiers inside them never confuse the scanner.
// ---------------------------------------------------------------------------

const DIRECTIVES = new Set(['proctime', 'import', 'interop', 'method', 'phrase', 'scope']);
const identRe = /[A-Za-z_]\w*/y;
const numRe = /0[xXbB][0-9a-fA-F_]+|\d[\d_]*(?:\.(?!\.)\d[\d_]*)?(?:[eE][+-]?\d+)?/y;
const runeRe = /'(?:\\.|[^'\\])'/y;
const dirRe = /#(\w+)/y;

function eol(text, i) {
  const e = text.indexOf('\n', i);
  return e < 0 ? text.length : e;
}

// Returns the index just past the closing quote. A `{` only starts an
// interpolation if its matching `}` is found on the same line, so a stray
// "{" in a string can't swallow the rest of the file.
function skipString(text, i, lineOnly = false, depth = 0) {
  const n = text.length;
  let j = i + 1;
  while (j < n) {
    const c = text[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '\n' && lineOnly) return -1;
    if (c === '{') {
      const e = skipInterp(text, j, depth + 1);
      if (e > 0) { j = e; continue; }
    } else if (c === '"') {
      return j + 1;
    }
    j++;
  }
  return lineOnly ? -1 : n;
}

function skipInterp(text, i, depth = 0) {
  if (depth > 3) return -1; // bounded: pathological lines can't blow up
  let d = 0;
  for (let k = i; k < text.length; k++) {
    const c = text[k];
    if (c === '\n') return -1;
    if (c === '"') {
      const e = skipString(text, k, true, depth + 1);
      if (e < 0) return -1;
      k = e - 1;
      continue;
    }
    if (c === '{') d++;
    else if (c === '}' && --d === 0) return k + 1;
  }
  return -1;
}

function lex(text) {
  const toks = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if ((c === '/' && text[i + 1] === '/') || (c === ';' && text[i + 1] === ';')) { i = eol(text, i); continue; }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === '#') {
      dirRe.lastIndex = i;
      const r = dirRe.exec(text);
      if (r && DIRECTIVES.has(r[1])) {
        toks.push({ type: 'directive', value: r[1], start: i, end: i + r[0].length });
        i += r[0].length;
      } else {
        i = eol(text, i); // '#' comment
      }
      continue;
    }
    if (c === '"') {
      const end = skipString(text, i);
      const closed = text[end - 1] === '"' && end - i >= 2;
      toks.push({ type: 'string', value: text.slice(i + 1, closed ? end - 1 : end), start: i, end });
      i = end;
      continue;
    }
    if (c === "'") {
      runeRe.lastIndex = i;
      const r = runeRe.exec(text);
      i += r ? r[0].length : 1;
      continue;
    }
    if (c >= '0' && c <= '9') {
      numRe.lastIndex = i;
      const r = numRe.exec(text);
      i += r ? r[0].length : 1;
      continue;
    }
    identRe.lastIndex = i;
    const r = identRe.exec(text);
    if (r && r.index === i) {
      toks.push({ type: 'ident', value: r[0], start: i, end: i + r[0].length });
      i += r[0].length;
      continue;
    }
    const three = text.substr(i, 3);
    const two = text.substr(i, 2);
    const v = three === '...' ? three : (two === '..' || two === '::' || two === ':=') ? two : c;
    toks.push({ type: 'punct', value: v, start: i, end: i + v.length });
    i += v.length;
  }
  return toks;
}

const isP = (t, v) => !!t && t.type === 'punct' && t.value === v;

function matchParen(toks, i) {
  let d = 0;
  for (let j = i; j < toks.length; j++) {
    if (isP(toks[j], '(')) d++;
    else if (isP(toks[j], ')') && --d === 0) return j;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Symbol extraction
// ---------------------------------------------------------------------------

function classifyValue(toks, j, text) {
  const a = toks[j];
  if (isP(a, '(')) {
    const k = matchParen(toks, j);
    if (k > 0) {
      let b = toks[k + 1];
      if (b && b.type === 'ident' && isP(toks[k + 2], '{')) b = toks[k + 2]; // optional return type
      if (isP(b, '{')) return { fn: true, params: text.slice(a.end, toks[k].start).trim() };
    }
  }
  return { fn: false };
}

/**
 * Returns top-level exports of a source text, ignoring anything inside
 * function bodies and inside `#scope local { ... }` blocks.
 */
function scanSymbols(text, toks = lex(text)) {
  const symbols = [];
  const imports = [];
  const stack = []; // 'block' | 'scope' | 'private'
  const atTop = () => stack.every((k) => k === 'scope');
  let pend = null;

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];

    if (t.type === 'directive') {
      if (t.value === 'scope') {
        const nx = toks[i + 1];
        const priv = nx && nx.type === 'ident' && nx.value === 'local';
        pend = { kind: priv ? 'private' : 'scope', until: i + 3 };
      } else if (t.value === 'import') {
        const s = toks[i + 1];
        if (s && s.type === 'string') {
          let alias = null;
          const as = toks[i + 2], nm = toks[i + 3];
          if (as && as.type === 'ident' && as.value === 'as' && nm && nm.type === 'ident') alias = nm.value;
          imports.push({ module: s.value, alias, start: s.start, end: s.end, private: !atTop() });
        }
      }
      continue;
    }

    if (t.type === 'punct') {
      if (t.value === '{') { stack.push(pend && i < pend.until ? pend.kind : 'block'); pend = null; }
      else if (t.value === '}') stack.pop();
      continue;
    }

    if (t.type !== 'ident' || !atTop()) continue;
    if (isP(toks[i - 1], '.')) continue;

    if ((t.value === 'struct' || t.value === 'enum') && toks[i + 1] && toks[i + 1].type === 'ident') {
      symbols.push({ name: toks[i + 1].value, kind: 'type', sig: toks[i + 1].value, detail: t.value });
      i++;
      continue;
    }

    const nx = toks[i + 1];
    if (!(isP(nx, '::') || isP(nx, ':='))) continue;

    const lineStart = text.lastIndexOf('\n', t.start - 1) + 1;
    const dir = /#(method|phrase)\b/.exec(text.slice(lineStart, t.start));
    const info = classifyValue(toks, i + 2, text);
    let kind = info.fn ? 'function' : nx.value === '::' ? 'constant' : 'variable';
    if (dir) kind = dir[1];
    symbols.push({
      name: t.value,
      kind,
      params: info.fn ? info.params : null,
      sig: info.fn ? `${t.value}(${info.params})` : t.value,
    });
  }
  return { symbols, imports };
}

// ---------------------------------------------------------------------------
// Index of the whole library
// ---------------------------------------------------------------------------

function walk(dir, depth = 0, out = []) {
  if (depth > 6 || out.length > 500) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.git')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, depth + 1, out);
    else if (e.name.endsWith('.vivi')) out.push(full);
  }
  return out;
}

function buildIndex(dir) {
  const modules = new Map();
  for (const file of walk(dir).sort()) {
    const id = path.relative(dir, file).replace(/\\/g, '/').replace(/\.vivi$/, '');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const { symbols, imports } = scanSymbols(text);
    const map = new Map();
    for (const s of symbols) if (!map.has(s.name)) map.set(s.name, s);
    modules.set(id, { id, file, symbols: map, imports });
  }
  return { dir, modules };
}

function samePath(a, b) {
  if (!a || !b) return false;
  if (path.resolve(a) === path.resolve(b)) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

const isPrelude = (id) => /(^|\/)_base$/.test(id);

// Exact ids only ("core/strings"). No case-insensitive or basename guessing,
// so "Strings" / "Vvtoml" are reported as unknown instead of silently accepted.
function resolveModule(index, name) {
  return index && index.modules.has(name) ? index.modules.get(name) : null;
}

// signatures in the same "name(params)" format the completion provider uses
function moduleSigs(index, name) {
  const m = resolveModule(index, name);
  if (!m) return null;
  return [...m.symbols.values()]
    .filter((s) => s.kind === 'function' || s.kind === 'constant' || s.kind === 'variable' || s.kind === 'type')
    .map((s) => s.sig);
}

// ---------------------------------------------------------------------------
// Document analysis -> semantic tokens
// ---------------------------------------------------------------------------

// Names declared or bound anywhere in this document. If you name a local `e`
// or `red`, we must not paint it as the library's `e` / `red()`.
function collectLocals(toks) {
  const s = new Set();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === 'ident') {
      if (isP(toks[i - 1], '.')) continue;
      const nx = toks[i + 1];
      if (isP(nx, ':=') || isP(nx, '::')) s.add(t.value);
      if (t.value === 'for') {
        for (let j = i + 1; j < Math.min(i + 8, toks.length); j++) {
          const u = toks[j];
          if (u.type === 'ident' && u.value === 'in') {
            for (let k = i + 1; k < j; k++) if (toks[k].type === 'ident') s.add(toks[k].value);
            break;
          }
          if (isP(u, '{')) break;
        }
      }
    } else if (isP(t, '(')) {
      const pv = toks[i - 1];
      if (pv && pv.type === 'ident' && /^(if|while|for|switch)$/.test(pv.value)) continue;
      const k = matchParen(toks, i);
      if (k < 0) continue;
      let b = toks[k + 1];
      if (b && b.type === 'ident' && isP(toks[k + 2], '{')) b = toks[k + 2];
      if (isP(b, '{')) {
        for (let j = i + 1; j < k; j++) {
          if (toks[j].type === 'ident' && !isP(toks[j - 1], '.')) s.add(toks[j].value);
        }
      }
    }
  }
  return s;
}

const KIND_TYPE = {
  function: 'viviFunction',
  phrase: 'viviFunction',
  method: 'viviMethod',
  constant: 'viviConstant',
  variable: 'viviVariable',
  type: 'viviType',
};

/**
 * opts: {
 *   requireImport?: boolean,            // only COLOR symbols whose module is in scope
 *   resolveExtra?: (name) => module|null, // non-stdlib modules (workspace files)
 *   selfFile?: string                     // fs path of the document being analyzed
 * }
 * returns { tokens, unknownImports, missingImports }
 *   missingImports: a stdlib symbol is used but its module is not imported
 */
function analyze(text, index, opts = {}) {
  const toks = lex(text);
  const { symbols: ownSymbols, imports } = scanSymbols(text, toks);
  const ownMethods = new Set(ownSymbols.filter((x) => x.kind === 'method').map((x) => x.name));
  const tokens = [];
  const unknownImports = [];
  const missingImports = [];
  const lookup = (name) => resolveModule(index, name) || (opts.resolveExtra ? opts.resolveExtra(name) : null);

  // Modules whose flat names are legitimately in scope in this file.
  // Top-level (non-private) imports inside an imported module are followed.
  const direct = new Set();
  const directMods = [];
  const addScope = (m, depth = 0) => {
    if (!m || direct.has(m.id) || depth > 4) return;
    direct.add(m.id);
    directMods.push(m);
    for (const i of m.imports || []) if (!i.private && !i.alias) addScope(lookup(i.module), depth + 1);
  };
  const aliases = new Map();

  for (const m of index.modules.values()) if (isPrelude(m.id)) addScope(m);
  // Editing a lib module itself: its own names are in scope, no import needed.
  if (opts.selfFile) {
    for (const m of index.modules.values()) if (samePath(m.file, opts.selfFile)) addScope(m);
  }
  for (const imp of imports) {
    const m = lookup(imp.module);
    if (!m) { unknownImports.push(imp); continue; }
    tokens.push({ start: imp.start, end: imp.end, type: 'viviModule' });
    if (imp.alias) aliases.set(imp.alias, m);
    else addScope(m);
  }

  // Name lookup: modules in scope win, then the rest of the stdlib (so we can
  // still tell the user *which* module they forgot to import).
  const visible = new Map(); // name -> { sym, mod }
  const methods = new Map();
  const ordered = [...directMods, ...[...index.modules.values()].filter((m) => !direct.has(m.id))];
  for (const m of ordered) {
    for (const sym of m.symbols.values()) {
      const target = sym.kind === 'method' ? methods : visible;
      if (!target.has(sym.name)) target.set(sym.name, { sym, mod: m });
    }
  }

  const locals = collectLocals(toks);
  const inScope = (ent) => direct.has(ent.mod.id);
  const note = (ent, t) => {
    if (!inScope(ent)) missingImports.push({ name: t.value, module: ent.mod.id, start: t.start, end: t.end });
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type !== 'ident') continue;
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const call = isP(next, '(');

    // `#import "core/sys" as sys`: the name after `as` is yours. Leave it to the grammar.
    if (prev && prev.type === 'ident' && prev.value === 'as' &&
        toks[i - 2] && toks[i - 2].type === 'string' &&
        toks[i - 3] && toks[i - 3].type === 'directive' && toks[i - 3].value === 'import') continue;

    if (isP(prev, '.')) {
      const head = toks[i - 2];
      if (head && head.type === 'ident' && aliases.has(head.value) && !isP(toks[i - 3], '.')) {
        const sym = aliases.get(head.value).symbols.get(t.value);
        if (sym && sym.kind !== 'method') tokens.push({ start: t.start, end: t.end, type: KIND_TYPE[sym.kind] });
      } else if (call) {
        const v = visible.get(t.value);
        const ent = methods.get(t.value) || (v && v.sym.kind === 'function' ? v : null);
        if (ent && (inScope(ent) || !opts.requireImport)) tokens.push({ start: t.start, end: t.end, type: 'viviMethod' });
        if (ent && !ownMethods.has(t.value)) note(ent, t); // a #method you declare yourself needs no import
      }
      continue;
    }

    if (aliases.has(t.value) && isP(next, '.')) {
      tokens.push({ start: t.start, end: t.end, type: 'viviNamespace' });
      continue;
    }

    if (aliases.has(t.value) || locals.has(t.value)) continue; // an alias is never a stdlib symbol
    const ent = visible.get(t.value);
    if (!ent) continue;
    const sym = ent.sym;
    if ((sym.kind === 'function' || sym.kind === 'phrase') && !call) continue;
    if (inScope(ent) || !opts.requireImport) tokens.push({ start: t.start, end: t.end, type: KIND_TYPE[sym.kind] });
    note(ent, t);
  }

  tokens.sort((a, b) => a.start - b.start);
  return { tokens, unknownImports, missingImports };
}

module.exports = { resolveLibDir, buildIndex, scanSymbols, analyze, moduleSigs, resolveModule, lex };