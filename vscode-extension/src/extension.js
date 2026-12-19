const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { parse, applyBlock, parseReply, symbolsFor } = require('./core');
const { Browser } = require('./cdp');
const { VsBrowser } = require('./vsbrowser');

const cfg = () => vscode.workspace.getConfiguration('conduit');
// Project root = the folder open in VS Code. Multi-root: the folder picked on the folder chip,
// else the active editor's folder, else the first one. Pinned while a task runs.
let pinnedRoot;
const root = () => {
  if (pinnedRoot) return pinnedRoot;
  const ws = vscode.workspace.workspaceFolders || [];
  const picked = ctx && ctx.workspaceState.get('rootFolder');
  const p = picked && ws.find((f) => f.uri.toString() === picked);
  const ed = vscode.window.activeTextEditor;
  const a = ed && vscode.workspace.getWorkspaceFolder(ed.document.uri);
  return (p || a || ws[0])?.uri;
};
const rel = (u) => vscode.workspace.asRelativePath(u, false);
const lf = (s) => s.replace(/\r\n/g, '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { SITES, siteFor } = require('./sites');
const aiUrl = () => cfg().get('aiUrl') || cfg().get('geminiUrl') || SITES.find((x) => x.name === 'Gemini Enterprise').url;
const urlHost = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};
const siteName = () => (siteFor(aiUrl()) || { name: urlHost(aiUrl()) || 'AI' }).name;
// Prefer the configured site's tab; fall back to any known AI tab.
const hostRe = () => {
  const s = siteFor(aiUrl());
  return s ? s.re : new RegExp(urlHost(aiUrl()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') || 'a^');
};

const PROTOCOL = `You are an autonomous coding agent inside the user's VS Code project. You cannot see any file unless you request it. A program executes every reply of yours, so reply ONLY in this format.

FORMAT (strict): ONE code block (triple backticks) whose lines are, in order:
@@BEGIN <n>
<optional lines starting with "# " = very short comments for the user>
<commands and edit blocks>
@@END <n>
<n> is the message id given at the end of each message. Write nothing outside the code block.

COMMANDS (one per line):
@@READ path            read a file (large files are truncated)
@@READ path 120-200    read a line range
@@LIST dir             list a directory ("." = project root)
@@GREP regex [glob]    case-insensitive search, e.g. @@GREP def main **/*.py
@@RUN command          run a shell command in the project root (user may need to approve)
@@DONE summary         the task is finished
@@ANSWER text          multi-line answer/explanation shown directly in chat (ends the turn; must be the last command)

EDITS (any number, may be combined with commands):
<<<<<<< SEARCH path/relative/to/root.ext
exact existing lines, copied verbatim, unique in the file
=======
new lines
>>>>>>> REPLACE
New file: empty SEARCH. Delete code: empty REPLACE. Never use line numbers or "..." inside SEARCH.

RULES:
- Explore first (LIST/GREP/READ), then edit. Read a file before editing it.
- Minimal edits only; never resend whole files.
- You may issue several commands in one reply; results arrive in the next message.
- After edits you get the outcome (plus errors/test output when available). Fix problems, then finish with @@DONE.`;

const PROTOCOL_PLAN = `You are a helpful AI software architect & coding assistant in PLAN (read-only) mode inside the user's VS Code project. You MUST NOT edit files, run commands or output SEARCH/REPLACE blocks.
A program executes your replies, so reply ONLY in this format.

FORMAT (strict): ONE code block (triple backticks) whose lines are, in order:
@@BEGIN <n>
<optional "# " short comment>
<optional read-only commands OR @@ANSWER followed by your full multi-line answer/plan>
@@END <n>
<n> is the message id given at the end of each message. Write nothing outside the code block.

READ-ONLY COMMANDS:
@@READ path            read a file
@@READ path 120-200    read a line range
@@LIST dir             list a directory ("." = project root)
@@GREP regex [glob]    case-insensitive search

ANSWERING:
@@ANSWER
<your complete, clear, structured answer or plan in the same language as the user (markdown allowed, but no triple backticks)>

RULES:
- Never edit files or run commands in Plan mode.
- General question: reply directly with @@ANSWER. Otherwise READ/LIST/GREP first, then @@ANSWER.`;

const RULES = `You are a code editing engine. Reply ONLY with edit blocks (no prose), all inside ONE code block:

<<<<<<< SEARCH path/relative/to/project/root.ext
exact existing lines to replace, copied verbatim
=======
new lines
>>>>>>> REPLACE

SEARCH must match existing code exactly and be unique in the file. Never use line numbers or "...". New file: empty SEARCH. Delete: empty REPLACE. Never output whole files.`;

let ctx, view, status, chatItem, chat, ext, statTimer, clipTimer;
// Active browser: VS Code integrated browser (default) or the external Edge/Chrome window.
const B = () => (embedded() ? chat : ext);
let last = '';
const pending = new Map();
const store = new Map();
let failed = [];
const history = [];
let appliedLog = [];
let pendingWaiter = null;
let running = false;
let cancelled = false;
let seq = 0;
let browserState = '';
let browserOk = false;
let browserUp = false;
let fileCache = { at: 0, list: [] };
let curStatus = 'idle';

// ---------- ui plumbing ----------
function push() {
  view &&
    view.webview.postMessage({
      t: 'state',
      pending: [...pending].map(([id, p]) => ({ id, path: p.rel, isNew: p.isNew })),
      failed: failed.map((f) => ({ path: f.path, err: f.err })),
      history: history.length,
      mode: cfg().get('mode'),
      agentMode: ctx.workspaceState.get('agentMode', 'build'),
      running,
      browser: browserState,
      browserOk,
      browserUp,
      site: siteName(),
      sites: SITES.map(({ g, name, url }) => ({ g, name, url })),
      workspace: root() ? path.basename(root().fsPath) : '',
      chat: !!(embedded() && chat && chat.visible),
      status: curStatus,
      watch: !!clipTimer,
    });
  if (!pending.size && pendingWaiter) {
    const r = pendingWaiter;
    pendingWaiter = null;
    r();
  }
}
const alog = (v, bad, kind) => view && view.webview.postMessage({ t: 'log', ok: !bad, v, kind });
const log = (ok, v) => alog(v, !ok);
const setStatus = (s) => ((curStatus = s), push());

// ---------- file helpers ----------
async function resolveFile(p) {
  const r = root();
  const abs = path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(r, p);
  try {
    await vscode.workspace.fs.stat(abs);
    return { uri: abs, exists: true };
  } catch {}
  const found = await vscode.workspace.findFiles('**/' + path.posix.basename(p), '**/node_modules/**', 5);
  if (found.length === 1) return { uri: found[0], exists: true };
  return { uri: abs, exists: false };
}

async function setText(uri, text) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const o = doc.getText();
  let a = 0;
  while (a < o.length && a < text.length && o[a] === text[a]) a++;
  let b = 0;
  while (b < o.length - a && b < text.length - a && o[o.length - 1 - b] === text[text.length - 1 - b]) b++;
  const we = new vscode.WorkspaceEdit();
  we.replace(uri, new vscode.Range(doc.positionAt(a), doc.positionAt(o.length - b)), text.slice(a, text.length - b));
  await vscode.workspace.applyEdit(we);
  await doc.save();
  return o;
}

function safe(p) {
  const r = root();
  const u = vscode.Uri.joinPath(r, p.replace(/\\/g, '/'));
  const rr = path.relative(r.fsPath, u.fsPath);
  if (rr.startsWith('..') || path.isAbsolute(rr)) throw new Error('path outside project');
  return u;
}

async function readText(u) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === u.fsPath);
  if (open) return lf(open.getText());
  const b = await vscode.workspace.fs.readFile(u);
  if (b.includes(0)) throw new Error('binary file');
  return lf(new TextDecoder().decode(b));
}

// ---------- edits: ingest / apply / revert ----------
async function ingest(text) {
  if (!root()) return log(false, 'Open a folder first.'), false;
  const blocks = parse(text);
  if (!blocks.length) return log(false, 'No SEARCH/REPLACE blocks found.'), false;
  pending.clear();
  failed = [];
  const groups = new Map();
  for (const b of blocks) {
    if (!groups.has(b.path)) groups.set(b.path, []);
    groups.get(b.path).push(b);
  }
  for (const [p, bs] of groups) {
    let r;
    try {
      r = await resolveFile(p);
      safe(path.relative(root().fsPath, r.uri.fsPath));
    } catch (e) {
      bs.forEach((b) => failed.push({ ...b, err: e.message }));
      continue;
    }
    let orig = '';
    let eol = '\n';
    if (r.exists) {
      try {
        const d = await vscode.workspace.openTextDocument(r.uri);
        orig = lf(d.getText());
        eol = d.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
      } catch {
        bs.forEach((b) => failed.push({ ...b, err: 'cannot open file as text' }));
        continue;
      }
    }
    let cur = orig;
    for (const b of bs) {
      const x = applyBlock(cur, b, r.exists);
      if (x.ok) cur = x.text;
      else failed.push({ ...b, err: x.err });
    }
    if (cur !== orig) {
      const id = Date.now() + '-' + pending.size;
      pending.set(id, { uri: r.uri, rel: rel(r.uri), orig, next: cur, isNew: !r.exists, eol });
      store.set(id, cur);
    }
  }
  push();
  log(!failed.length, `${pending.size} file(s) ready` + (failed.length ? `, ${failed.length} block(s) FAILED` : ''));
  return true;
}

async function writeItem(p) {
  const text = p.next.replace(/\n/g, p.eol);
  if (p.isNew) {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(p.uri, '..'));
    await vscode.workspace.fs.writeFile(p.uri, new TextEncoder().encode(text));
    return { uri: p.uri, orig: null };
  }
  return { uri: p.uri, orig: await setText(p.uri, text) };
}

async function applyIds(ids) {
  const batch = [];
  const names = [];
  for (const id of ids) {
    const p = pending.get(id);
    if (!p) continue;
    try {
      batch.push(await writeItem(p));
      names.push(p.rel);
      pending.delete(id);
    } catch (e) {
      log(false, 'Apply failed: ' + p.rel + ' ' + e.message);
    }
  }
  if (batch.length) {
    history.push(batch);
    appliedLog.push(...names);
    log(true, `APPLIED: ${names.join(', ')}`);
  }
  push();
  return names;
}

async function revert() {
  const batch = history.pop();
  if (!batch) return log(false, 'Nothing to revert.');
  for (const it of batch.slice().reverse()) {
    try {
      if (it.orig === null) await vscode.workspace.fs.delete(it.uri);
      else await setText(it.uri, it.orig);
    } catch (e) {
      log(false, 'Revert error: ' + e.message);
    }
  }
  log(true, 'REVERTED last batch');
  push();
}

async function showDiff(id) {
  const p = pending.get(id);
  if (!p) return;
  const left = p.isNew ? vscode.Uri.from({ scheme: 'aidiff', path: '/empty' }) : p.uri;
  const right = vscode.Uri.from({ scheme: 'aidiff', path: '/' + p.rel, query: id });
  vscode.commands.executeCommand('vscode.diff', left, right, 'AI edit: ' + p.rel);
}

function waitPending() {
  return pending.size ? new Promise((r) => (pendingWaiter = r)) : Promise.resolve();
}

async function notifyPending() {
  const pick = await vscode.window.showInformationMessage(`AI edits ready: ${pending.size} file(s)`, 'Apply All', 'Review', 'Reject');
  if (pick === 'Apply All') applyIds([...pending.keys()]);
  else if (pick === 'Review') [...pending.keys()].forEach(showDiff);
  else if (pick === 'Reject') (pending.clear(), push());
}

// ---------- agent tools ----------
const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', '__pycache__', '.venv', 'venv', '.idea', '.next', 'target']);
const SKIP_GLOB = '**/{node_modules,.git,dist,out,build,__pycache__,.venv,venv}/**';
const clip = (s, n = cfg().get('maxResultChars')) => (s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s);

async function tree(u, depth, prefix, out) {
  const es = (await vscode.workspace.fs.readDirectory(u))
    .filter(([n]) => !SKIP.has(n) && !n.startsWith('.'))
    .sort((a, b) => (b[1] & 2) - (a[1] & 2) || a[0].localeCompare(b[0]));
  for (const [n, t] of es) {
    if (out.length > 250) return void out.push('...');
    const d = !!(t & vscode.FileType.Directory);
    out.push(prefix + n + (d ? '/' : ''));
    if (d && depth > 1) await tree(vscode.Uri.joinPath(u, n), depth - 1, prefix + '  ', out);
  }
}

async function doRead(a) {
  const m = a.match(/^(.*?)(?:\s+(\d+)\s*-\s*(\d+))?$/);
  const p = m[1].trim().replace(/^["'`]|["'`]$/g, '');
  const L = (await readText(safe(p))).split('\n');
  let s = 1;
  let e = L.length;
  if (m[2]) (s = Math.max(1, +m[2]), (e = Math.min(+m[3], L.length)));
  return `--- READ ${p} (lines ${s}-${e} of ${L.length}) ---\n${clip(L.slice(s - 1, e).join('\n'))}\n--- END ---`;
}

async function doList(a) {
  const d = a.trim() || '.';
  const u = d === '.' ? root() : safe(d);
  const es = (await vscode.workspace.fs.readDirectory(u)).filter(([n]) => !SKIP.has(n)).sort();
  return `--- LIST ${d} ---\n` + es.slice(0, 300).map(([n, t]) => n + (t & vscode.FileType.Directory ? '/' : '')).join('\n');
}

async function doGrep(a) {
  const tk = a.trim().split(/\s+/);
  let glob = '**/*';
  if (tk.length > 1 && /[*/]|^\*?\.\w+$/.test(tk[tk.length - 1])) glob = tk.pop();
  const pat = tk.join(' ');
  let re;
  try {
    re = new RegExp(pat, 'i');
  } catch {
    re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
  const files = await vscode.workspace.findFiles(glob, SKIP_GLOB, 3000);
  const hits = [];
  for (const f of files) {
    if (hits.length >= 80) break;
    let t;
    try {
      if ((await vscode.workspace.fs.stat(f)).size > 300000) continue;
      t = await readText(f);
    } catch {
      continue;
    }
    const L = t.split('\n');
    for (let i = 0; i < L.length && hits.length < 80; i++) if (re.test(L[i])) hits.push(`${rel(f)}:${i + 1}: ${L[i].trim().slice(0, 200)}`);
  }
  return `--- GREP ${a} (${hits.length} hits) ---\n` + hits.join('\n');
}

function exec(cmd, timeout = 120000) {
  return new Promise((res) =>
    cp.exec(cmd, { cwd: root().fsPath, timeout, maxBuffer: 1 << 24 }, (e, so, se) =>
      res(clip(`${so}${se}`.trim(), 6000) + `\n[exit ${e ? (e.code ?? 'error') : 0}]`)
    )
  );
}

async function doRun(cmd) {
  if (!cfg().get('autoRun')) {
    const pick = await vscode.window.showWarningMessage('The AI wants to run in your project:\n\n' + cmd, { modal: true }, 'Run', 'Skip');
    if (pick !== 'Run') return `--- RUN ${cmd} ---\nSKIPPED by user`;
  }
  return `--- RUN ${cmd} ---\n` + (await exec(cmd));
}

function runAct(a) {
  if (a.c === 'READ') return doRead(a.a);
  if (a.c === 'LIST') return doList(a.a);
  if (a.c === 'GREP') return doGrep(a.a);
  if (a.c === 'RUN') return doRun(a.a);
  return Promise.resolve('');
}

function diagFor(uris) {
  const o = [];
  for (const u of uris)
    for (const d of vscode.languages.getDiagnostics(u))
      if (d.severity <= 1) o.push(`${rel(u)}:${d.range.start.line + 1}: ${d.severity ? 'warning' : 'error'}: ${d.message}`);
  return o.slice(0, 30);
}

async function doEdits(body) {
  if (!(await ingest(body)) && !failed.length) return '--- EDITS ---\nNo valid edit blocks.';
  const snap = [...pending.values()].map((p) => p.rel);
  const h0 = history.length;
  appliedLog = [];
  if (pending.size) {
    if (cfg().get('mode') === 'auto') await applyIds([...pending.keys()]);
    else {
      setStatus('waiting for your approval of the edits (sidebar / notification)');
      notifyPending();
      await waitPending();
    }
  }
  const out = [`--- EDITS ---\nApplied: ${appliedLog.join(', ') || 'none'}`];
  const rejected = snap.filter((x) => !appliedLog.includes(x));
  if (rejected.length) out.push('Rejected by user: ' + rejected.join(', '));
  for (const f of failed) out.push(`FAILED edit block for ${f.path}: ${f.err}. Use @@READ to see the current text, then resend with exact lines.`);
  if (appliedLog.length) {
    await sleep(1500);
    const d = diagFor(history.slice(h0).flat().map((i) => i.uri));
    if (d.length) out.push('PROBLEMS reported by VS Code:\n' + d.join('\n'));
    const cmd = cfg().get('checkCommand');
    if (cmd) {
      alog('> check: ' + cmd);
      out.push(`CHECK \`${cmd}\`:\n` + (await exec(cmd)));
    }
  }
  return out.join('\n');
}

// ---------- browser (Edge via CDP) ----------
function findEdge() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const list = [
    cfg().get('browserPath'),
    pf86 + '\\Microsoft\\Edge\\Application\\msedge.exe',
    pf + '\\Microsoft\\Edge\\Application\\msedge.exe',
    pf + '\\Google\\Chrome\\Application\\chrome.exe',
    pf86 + '\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  return list.find((p) => fs.existsSync(p));
}

async function launchBrowser() {
  if (embedded()) {
    try {
      return await chat.open(false);
    } catch (e) {
      forceExternal = true;
      try {
        chat.close();
      } catch {}
      log(false, `Integrated browser failed (${e.message}) - using the external browser window instead.`);
      push();
    }
  }
  if (await ext.alive()) return;
  const exe = findEdge();
  if (!exe) throw new Error('Edge/Chrome not found. Set conduit.browserPath.');
  const dir = path.join(ctx.globalStorageUri.fsPath, 'browser-profile');
  fs.mkdirSync(dir, { recursive: true });
  const c = cp.spawn(
    exe,
    [
      `--remote-debugging-port=${cfg().get('debugPort')}`,
      `--user-data-dir=${dir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=CalculateNativeWinOcclusion',
      aiUrl(),
    ],
    { detached: true, stdio: 'ignore' }
  );
  c.on('error', () => {});
  c.unref();
  for (let i = 0; i < 40 && !(await ext.alive()); i++) await sleep(500);
  if (!(await ext.alive())) throw new Error('Browser did not start with remote debugging.');
}

// Where the AI page lives: VS Code's integrated browser (1.112+) unless conduit.browserView = "window".
// forceExternal is set when the integrated browser fails, so the external window keeps the agent usable.
let forceExternal = false;
const embedded = () => !forceExternal && cfg().get('browserView') !== 'window' && VsBrowser.supported();

// External window mode only: move the window off-screen / back (a minimized window stops painting).
const OFF = { left: -12000, top: -12000, width: 1280, height: 900 };
async function browserWindow(show, quiet) {
  try {
    if (!(await ext.alive())) {
      if (!show) return;
      await launchBrowser();
    }
    const tabs = await ext.tabs();
    const t = tabs.find((x) => hostRe().test(x.url)) || tabs[0];
    if (!t) throw new Error('no browser tab');
    await ext.setWindow(t.id, show ? { left: 60, top: 40, width: 1280, height: 880 } : OFF, show);
    if (!quiet) vscode.window.setStatusBarMessage(show ? 'Conduit: AI browser window shown' : 'Conduit: AI browser window hidden', 2500);
  } catch (e) {
    if (!quiet) vscode.window.setStatusBarMessage('Conduit: ' + e.message, 3000);
  }
}

async function showAI(focus = true) {
  if (embedded()) await chat.show(focus);
  else await browserWindow(true);
  refreshBrowser();
}
async function hideAI() {
  if (embedded()) await chat.hide();
  else await browserWindow(false);
  refreshBrowser();
}
async function toggleAI() {
  if (embedded()) await chat.toggle();
  else await browserWindow(true);
  refreshBrowser();
}

async function refreshBrowser() {
  browserUp = await B().alive();
  browserOk = browserUp && !!(await B().target(hostRe()));
  browserState = !browserUp ? 'closed' : browserOk ? 'ready' : 'sign in';
  push();
}

// Open a URL in the controlled browser (new tab if it is already running).
async function openInBrowser(url) {
  if (embedded()) {
    try {
      return await chat.navigate(url);
    } catch (e) {
      forceExternal = true;
      try {
        chat.close();
      } catch {}
      log(false, `Integrated browser failed (${e.message}) - using the external browser window instead.`);
      push();
    }
  }
  if (!(await ext.alive())) return launchBrowser();
  await ext.newTab(url);
}

async function ensureGemini() {
  await launchBrowser();
  for (let i = 0; i < 10; i++) {
    if (await B().target(hostRe())) return;
    await sleep(1000);
  }
  if (embedded()) await chat.reveal();
  throw new Error(`${siteName()} not ready. Sign in to ${siteName()} in the ${embedded() ? 'AI Chat tab (then hide it with Ctrl+Alt+C)' : 'Conduit browser window'}, then press Send again.`);
}

async function ask(body) {
  const id = ++seq;
  const max = cfg().get('maxMessageChars');
  if (body.length > max) body = body.slice(0, max) + '\n...[message truncated]';
  const text = `${body}\n\n[Message id ${id}] Finish your code block with the line @@END ${id} (and start it with @@BEGIN ${id}).`;
  return B().send({ id, text, timeoutMs: cfg().get('replyTimeoutSec') * 1000 }, hostRe(), {
    inputSel: cfg().get('inputSelector'),
    sendSel: cfg().get('sendSelector'),
  });
}

// ---------- the agent ----------
const SYM_EXT = /\.(m?[jt]sx?|cjs|py|cs|java|kt|go|rs|php|rb)$/i;
// Compact project map: one line per file with its top-level declarations, inside a small budget.
async function projectSymbols(budget = 5000, maxFiles = 200) {
  const lines = [];
  let size = 0;
  let n = 0;
  for (const f of await listFiles()) {
    if (size > budget || n >= maxFiles) break;
    if (!SYM_EXT.test(f)) continue;
    try {
      const u = safe(f);
      if ((await vscode.workspace.fs.stat(u)).size > 400000) continue;
      const sy = symbolsFor(f, await readText(u));
      if (!sy.length) continue;
      n++;
      const line = `${f}: ${sy.slice(0, 20).join(', ')}`;
      lines.push(line);
      size += line.length;
    } catch {}
  }
  return lines.length ? `\nKEY SYMBOLS (top-level declarations - read a file for the full source):\n${lines.join('\n')}\n` : '';
}

async function projectInfo(task) {
  if (!root()) return `PROJECT: (no folder open)\n\nTASK:\n${task}\n`;
  const out = [];
  await tree(root(), 3, '', out);
  const ed = vscode.window.activeTextEditor;
  let s = `PROJECT: ${vscode.workspace.name}\nTREE:\n${out.join('\n')}\n${await projectSymbols()}`;
  const att = await mentionContext(task);
  if (att) s += att;
  s += `\nTASK:\n${task}\n`;
  if (ed && ed.document.uri.scheme === 'file') {
    s += `\nFile open in the user's editor: ${rel(ed.document.uri)}\n`;
    if (!ed.selection.isEmpty)
      s += `User selected lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n${lf(ed.document.getText(ed.selection))}\n`;
  }
  const d = diagFor(vscode.workspace.textDocuments.filter((x) => x.uri.scheme === 'file').map((x) => x.uri));
  if (d.length) s += `\nCurrent problems:\n${d.join('\n')}\n`;
  return s + '\nStart by exploring with commands, edit directly if you already know what to change, or use @@ANSWER for Q&A.';
}

async function listFiles() {
  if (!root()) return [];
  if (Date.now() - fileCache.at < 10000) return fileCache.list;
  const fs_ = await vscode.workspace.findFiles('**/*', SKIP_GLOB, 5000);
  fileCache = { at: Date.now(), list: fs_.map(rel).sort() };
  return fileCache.list;
}

async function mentionContext(task) {
  const set = new Set(await listFiles());
  const ps = [...new Set([...task.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1].replace(/[.,;:!?)]+$/, '')))].filter((p) => set.has(p));
  const out = [];
  for (const p of ps.slice(0, 8)) {
    try {
      out.push(`=== FILE: ${p} ===\n${clip(await readText(safe(p)), 15000)}\n=== END FILE ===`);
    } catch {}
  }
  return out.length ? `\nFILES ATTACHED BY THE USER (already read for you):\n${out.join('\n\n')}\n` : '';
}

async function runAgent(task) {
  if (running) return log(false, 'Agent already running.');
  const isPlan = ctx.workspaceState.get('agentMode', 'build') === 'plan';
  if (!root() && !isPlan) return log(false, 'Open a project folder first, or switch to Plan mode for questions only.');
  task = (task || ctx.workspaceState.get('task', '')).trim();
  if (!task) return log(false, 'Write a task first.');
  await ctx.workspaceState.update('task', '');
  view && view.webview.postMessage({ t: 'clearTask' });
  running = true;
  cancelled = false;
  pinnedRoot = root();
  push();
  try {
    alog(task, false, 'user');
    setStatus(`opening ${siteName()}…`);
    await ensureGemini();
    let msg = (isPlan ? PROTOCOL_PLAN : PROTOCOL) + '\n\n' + (await projectInfo(task));
    let bad = 0;
    const maxSteps = cfg().get('maxSteps');
    for (let step = 1; step <= maxSteps && !cancelled; step++) {
      setStatus(`step ${step}/${maxSteps} · waiting for ${siteName()}`);
      const r = await ask(msg);
      if (cancelled) break;
      const p = parseReply(r);
      p.notes.forEach((n) => alog('AI: ' + n));
      if (p.answer !== null) {
        if (!isPlan && p.edits.length) await doEdits(r);
        alog(p.answer, false, 'ai');
        break;
      }
      if (!p.acts.length && (!p.edits.length || isPlan) && p.done === null) {
        if (isPlan && r.trim()) {
          alog(r.trim(), false, 'ai');
          break;
        }
        if (++bad > 2) throw new Error('The AI did not follow the format:\n' + r.slice(0, 300));
        msg = isPlan
          ? 'Reply ONLY in the required format: one code block with @@BEGIN/@@END and either read-only commands or @@ANSWER followed by your response.'
          : 'Your last reply had no valid commands. Reply ONLY in the required format: one code block with @@BEGIN/@@END, commands and edit blocks.';
        continue;
      }
      bad = 0;
      const res = [];
      for (const a of p.acts) {
        if (cancelled) break;
        if (isPlan && a.c === 'RUN') {
          res.push(`--- RUN ${a.a} ---\nNot allowed in Plan mode.`);
          continue;
        }
        setStatus(`step ${step} · ${a.c.toLowerCase()} ${a.a}`);
        alog(`> ${a.c} ${a.a}`);
        try {
          res.push(await runAct(a));
        } catch (e) {
          res.push(`--- ${a.c} ${a.a} ---\nERROR: ${e.message}`);
        }
      }
      if (!isPlan && p.edits.length && !cancelled) res.push(await doEdits(r));
      if (p.done !== null) {
        isPlan ? alog(p.done, false, 'ai') : alog('DONE: ' + p.done);
        break;
      }
      msg = 'RESULTS:\n' + res.join('\n\n');
    }
    if (!cancelled && !isPlan) alog('=== finished');
  } catch (e) {
    alog(cancelled ? 'Stopped.' : 'ERROR: ' + e.message, !cancelled);
  } finally {
    running = false;
    cancelled = false;
    pinnedRoot = undefined;
    B().cancel();
    setStatus('idle');
    refreshBrowser();
  }
}

function stopAgent() {
  if (!running) return;
  cancelled = true;
  B().cancel();
  pending.clear();
  push();
}

async function testBridge() {
  try {
    setStatus('testing...');
    await ensureGemini();
    const r = await ask('Connection test. Reply ONLY with a code block containing exactly one line: # pong');
    log(true, `Bridge OK. ${siteName()} replied: ` + r.trim().slice(0, 80));
  } catch (e) {
    log(false, 'Bridge test failed: ' + e.message);
  } finally {
    B().cancel();
    setStatus('idle');
  }
}

// ---------- manual mode (copy / paste) ----------
async function expand(uris) {
  const files = [];
  for (const u of uris) {
    const s = await vscode.workspace.fs.stat(u);
    if (s.type & vscode.FileType.Directory) files.push(...(await vscode.workspace.findFiles(new vscode.RelativePattern(u, '**/*'), SKIP_GLOB, 40)));
    else files.push(u);
  }
  return files;
}

async function buildPrompt(uris) {
  let files = uris && uris.length ? await expand(uris) : [];
  const ed = vscode.window.activeTextEditor;
  if (!files.length && ed) files = [ed.document.uri];
  if (!files.length) throw new Error('Select a file or open one in the editor.');
  const parts = [];
  let focus = '';
  for (const u of files) {
    let doc;
    try {
      doc = await vscode.workspace.openTextDocument(u);
    } catch {
      continue;
    }
    if (doc.getText().length > 300000) continue;
    parts.push(`=== FILE: ${rel(u)} ===\n${lf(doc.getText())}\n=== END FILE ===`);
    if (ed && ed.document.uri.toString() === u.toString() && !ed.selection.isEmpty)
      focus = `${rel(u)} lines ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}:\n${lf(doc.getText(ed.selection))}`;
  }
  if (!parts.length) throw new Error('No readable text files.');
  const task = ctx.workspaceState.get('task', '').trim() || '(describe the change)';
  return `${RULES}\n\nTASK:\n${task}\n${focus ? `\nFOCUS (selected by the user):\n${focus}\n` : ''}\nFILES:\n${parts.join('\n\n')}`;
}

async function copyPrompt(uri, uris) {
  try {
    const list = uris && uris.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
    const t = await buildPrompt(list);
    last = t;
    await vscode.env.clipboard.writeText(t);
    log(true, 'Prompt copied -> paste into your AI chat, then copy its code block.');
  } catch (e) {
    vscode.window.showErrorMessage(e.message);
  }
}

async function onClip() {
  let t;
  try {
    t = await vscode.env.clipboard.readText();
  } catch {
    return;
  }
  if (t === last) return;
  last = t;
  if (running || !t.includes('<<<<<<< SEARCH') || !t.includes('>>>>>>> REPLACE')) return;
  if (!(await ingest(t))) return;
  if (cfg().get('mode') === 'auto' && !failed.length) return applyIds([...pending.keys()]);
  vscode.commands.executeCommand('conduit.view.focus');
  notifyPending();
}

async function watchClip(on) {
  clearInterval(clipTimer);
  clipTimer = undefined;
  if (on) {
    last = await vscode.env.clipboard.readText();
    clipTimer = setInterval(onClip, 1000);
  }
  push();
}

// ---------- webview ----------
const ICON = {
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  caret: '<svg class="caret" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
};
function html(n, task) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const css = fs.readFileSync(path.join(__dirname, 'media', 'webview.css'), 'utf8');
  const js = ['qrcode.js', 'support.js', 'webview.js'].map((f) => fs.readFileSync(path.join(__dirname, 'media', f), 'utf8')).join('\n;\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${n}'">
<style>${css}</style></head><body>
<header class="header">
  <div class="brand"><span class="brand-title" style="color:var(--primary)">&gt;_</span><span class="brand-title">conduit</span></div>
  <div class="header-right">
    <button id="newChat" class="icon-btn" title="New session (/new)">${ICON.plus}</button>
    <button id="browserBtn" class="icon-btn" title="Show / hide AI chat in VS Code (Ctrl+Alt+C)">${ICON.globe}</button>
    <button id="revert" class="icon-btn" title="Revert last applied batch (/revert)">${ICON.undo}</button>
    <button id="toggleSettings" class="icon-btn" title="Settings">${ICON.gear}</button>
  </div>
</header>
<div class="stage">
  <main class="feed" id="feed">
    <section class="welcome">
      <div class="logo-mark">&gt;_</div>
      <h1>What should we build?</h1>
      <p>Conduit drives your web AI (Gemini Enterprise, ChatGPT, Claude…)<br>right here in VS Code and edits this workspace.</p>
      <div class="suggest">
        <button data-q="Explain how this project is structured and what each main file does.">Explain this project</button>
        <button data-q="Review the code for bugs and risky logic, then fix the most important ones.">Find &amp; fix bugs</button>
        <button data-q="Add ">Add a feature…</button>
      </div>
    </section>
    <div id="log"></div>
    <section class="edits-panel">
      <div class="edits-header">
        <span><span class="tag warn">review</span> Pending edits</span>
        <div class="edits-actions"><button id="reject" class="ghost">Reject</button><button id="all" class="primary">Apply all</button></div>
      </div>
      <div id="list"></div><div id="fails"></div>
    </section>
  </main>
  <section class="sheet" id="supportSheet">
    <div class="sheet-head"><span class="sheet-title">Support</span><span></span><button class="icon-btn" id="supportClose" title="Close">${ICON.x}</button></div>
    <div class="settings-body support-body">
      <div class="support-hero"><div class="heart-mark">♥</div><h2>Conduit is free &amp; open source</h2><p class="muted">If it saves you time, a coffee keeps the 30 AI-site adapters working.</p></div>
      <div class="pp-box" id="ppBox">
        <div class="pp-head"><span class="tag pp">PromptPay</span> Thai QR · scan with any bank app</div>
        <div class="qr" id="ppQr"></div>
        <div class="pp-name" id="ppName"></div>
        <div class="amounts" id="ppAmounts"><button class="ghost sm on" data-a="0">Any</button><button class="ghost sm" data-a="50">฿50</button><button class="ghost sm" data-a="100">฿100</button><button class="ghost sm" data-a="200">฿200</button><button class="ghost sm" data-a="500">฿500</button></div>
      </div>
      <div class="support-links"><button id="gumroadBtn" class="primary">Card / international (Gumroad)</button><button id="kofiBtn" class="ghost">Ko-fi</button><button id="contactBtn" class="ghost">Team setup &amp; custom work</button></div>
      <div id="supportEmpty" class="muted small center">Support links are not set yet — edit <code>media/support.js</code>.</div>
      <div class="foot muted small">MIT License · © Lowcode · t.me/lowcode</div>
    </div>
  </section>
  <section class="sheet" id="settingsDrawer">
    <div class="sheet-head"><span class="sheet-title">Settings</span><span></span><button class="icon-btn" id="settingsClose" title="Close">${ICON.x}</button></div>
    <div class="settings-body">
      <div class="group-label">Browser</div>
      <div class="btn-row"><button id="openBrowser2" class="ghost sm">Show AI chat</button><button id="hideBrowser" class="ghost sm">Hide (keeps running)</button><button id="closeBrowser" class="ghost sm">Close</button><button id="test" class="ghost sm">Test connection</button><button id="openSettings" class="ghost sm">All settings…</button></div>
      <div class="group-label">Manual mode <span class="muted">(no browser automation)</span></div>
      <div class="btn-row"><button id="copy" class="ghost sm">Copy prompt (active file)</button><button id="watch" class="ghost sm">Clipboard watch: off</button></div>
      <textarea id="paste" placeholder="…or paste the AI's edit blocks here"></textarea>
      <div class="btn-row" style="margin-top:6px"><button id="parse" class="ghost sm">Parse edits</button></div>
      <div class="foot muted small">© Lowcode · t.me/lowcode</div>
    </div>
  </section>
</div>
<footer class="composer-wrap">
  <div class="popup" id="mention"></div>
  <div class="composer">
    <textarea id="task" rows="1" placeholder="Ask anything… / for commands, @ for files">${esc(task)}</textarea>
    <div class="composer-bar">
      <div class="bar-left">
        <button id="plusBtn" class="bar-btn icon" title="Mention a file (@)">${ICON.plus}</button>
        <button id="agentBtn" class="bar-btn" title="Agent mode"><b id="agentLabel">Build</b>${ICON.caret}</button>
        <button id="approvalBtn" class="bar-btn" title="Edit approval"><b id="approvalLabel">Ask</b><span id="approvalSub">review</span>${ICON.caret}</button>
      </div>
      <button id="send" class="send-btn" title="Send (Enter)" aria-label="Send">
        <svg class="i-send" viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
        <svg class="i-stop" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>
      </button>
    </div>
  </div>
  <div class="context-bar">
    <div class="ctx-left">
      <button class="chip" id="folderChip" title="Workspace folder">${ICON.folder}<span id="folder">workspace</span></button>
      <button class="chip" id="tabpill" title="AI site"><span class="dot"></span><span id="tabinfo">…</span></button>
    </div>
    <div class="ctx-right"><span class="status"><span class="pulse"></span><span id="st">Ready</span></span><button id="supportPill" class="plan-pill heart" title="Support Conduit">♥ support</button></div>
  </div>
  <div class="menu" id="menu"></div>
</footer>
<script nonce="${n}">${js}</script>
</body></html>`;
}

async function pickFolder() {
  const ws = vscode.workspace.workspaceFolders || [];
  if (!ws.length) return vscode.commands.executeCommand('workbench.action.files.openFolder');
  if (ws.length === 1) return vscode.commands.executeCommand('revealInExplorer', ws[0].uri);
  const f = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Folder Conduit works in' });
  if (f) await ctx.workspaceState.update('rootFolder', f.uri.toString());
  push();
}

class View {
  resolveWebviewView(v) {
    view = v;
    v.webview.options = { enableScripts: true };
    v.webview.html = html(Math.random().toString(36).slice(2), ctx.workspaceState.get('task', ''));
    v.onDidDispose(() => (view = undefined));
    v.webview.onDidReceiveMessage(async (m) => {
      switch (m.t) {
        case 'ready': return push();
        case 'task': return ctx.workspaceState.update('task', m.v);
        case 'start': return runAgent(m.v);
        case 'stop': return stopAgent();
        case 'open':
        case 'showBrowser': return showAI().catch((e) => log(false, e.message));
        case 'chatToggle': return toggleAI().catch((e) => log(false, e.message));
        case 'hideBrowser': return hideAI();
        case 'closeBrowser': return embedded() ? (chat.close(), refreshBrowser()) : undefined;
        case 'folder': return pickFolder();
        case 'test': return testBridge();
        case 'mode': return cfg().update('mode', m.v, vscode.ConfigurationTarget.Global).then(push);
        case 'agentMode': return ctx.workspaceState.update('agentMode', m.v === 'plan' ? 'plan' : 'build').then(push);
        case 'diff': return showDiff(m.v);
        case 'apply': return applyIds([m.v]);
        case 'rejectOne': return (pending.delete(m.v), push());
        case 'all': return applyIds([...pending.keys()]);
        case 'discard': return (pending.clear(), (failed = []), push());
        case 'revert': return revert();
        case 'copy': return copyPrompt();
        case 'watch': return watchClip(!clipTimer);
        case 'parse': return ingest(m.v);
        case 'files': return listFiles().then((l) => v.webview.postMessage({ t: 'files', v: l }));
        case 'openSettings': return vscode.commands.executeCommand('workbench.action.openSettings', 'conduit');
        case 'site':
          await cfg().update('aiUrl', m.v, vscode.ConfigurationTarget.Global);
          push();
          return openInBrowser(m.v).then(refreshBrowser, (e) => log(false, e.message));
        case 'siteCustom': {
          const u = await vscode.window.showInputBox({ prompt: 'AI chat URL (https://…)', value: aiUrl(), validateInput: (x) => (/^https?:\/\//.test(x) ? null : 'Must start with http(s)://') });
          if (!u) return;
          await cfg().update('aiUrl', u, vscode.ConfigurationTarget.Global);
          push();
          return openInBrowser(u).then(refreshBrowser, (e) => log(false, e.message));
        }
        case 'openUrl':
          if (/^https:\/\//.test(m.v || '')) vscode.env.openExternal(vscode.Uri.parse(m.v));
          return;
      }
    });
    push();
  }
}

function activate(c) {
  ctx = c;
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.text = '$(terminal) Conduit';
  status.command = 'conduit.view.focus';
  status.show();
  chatItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  chatItem.text = '$(comment-discussion) AI';
  chatItem.tooltip = 'Show / hide AI chat (Ctrl+Alt+C)';
  chatItem.command = 'conduit.toggleChat';
  chatItem.show();
  ext = new Browser(cfg().get('debugPort'));
  chat = new VsBrowser({ url: aiUrl, name: siteName, onChange: () => refreshBrowser() });
  statTimer = setInterval(refreshBrowser, 4000);
  refreshBrowser();
  ctx.subscriptions.push(
    status,
    chatItem,
    chat,
    { dispose: () => (clearInterval(statTimer), clearInterval(clipTimer), ext.cancel()) },
    vscode.window.onDidChangeActiveTextEditor(() => (vscode.workspace.workspaceFolders || []).length > 1 && !running && push()),
    vscode.workspace.onDidChangeWorkspaceFolders(push),
    vscode.workspace.registerTextDocumentContentProvider('aidiff', { provideTextDocumentContent: (u) => store.get(u.query) || '' }),
    vscode.window.registerWebviewViewProvider('conduit.view', new View(), { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('conduit.startAgent', async () => {
      let t = ctx.workspaceState.get('task', '').trim();
      if (!t) t = (await vscode.window.showInputBox({ prompt: 'Task for the agent' })) || '';
      if (t) (await ctx.workspaceState.update('task', t), runAgent(t));
    }),
    vscode.commands.registerCommand('conduit.stopAgent', stopAgent),
    vscode.commands.registerCommand('conduit.openBrowser', () => showAI().catch((e) => vscode.window.showErrorMessage(e.message))),
    vscode.commands.registerCommand('conduit.toggleChat', () => toggleAI().catch((e) => vscode.window.showErrorMessage(e.message))),
    vscode.commands.registerCommand('conduit.showChat', () => showAI().catch((e) => vscode.window.showErrorMessage(e.message))),
    vscode.commands.registerCommand('conduit.hideChat', hideAI),
    vscode.commands.registerCommand('conduit.closeChat', () => (chat.close(), refreshBrowser())),
    vscode.commands.registerCommand('conduit.hideBrowserWindow', () => browserWindow(false)),
    vscode.commands.registerCommand('conduit.showBrowserWindow', () => browserWindow(true)),
    vscode.commands.registerCommand('conduit.copyPrompt', (u, us) => copyPrompt(u, us)),
    vscode.commands.registerCommand('conduit.applyClipboard', async () => {
      if (await ingest(await vscode.env.clipboard.readText())) applyIds([...pending.keys()]);
    }),
    vscode.commands.registerCommand('conduit.revert', revert),
    vscode.commands.registerCommand('conduit.toggleMode', async () => {
      const m = cfg().get('mode') === 'auto' ? 'ask' : 'auto';
      await cfg().update('mode', m, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage('Conduit mode: ' + m, 3000);
      push();
    })
  );
  if (cfg().get('watchClipboard')) watchClip(true);
}

exports.activate = activate;
exports.deactivate = () => {
  clearInterval(statTimer);
  clearInterval(clipTimer);
};
