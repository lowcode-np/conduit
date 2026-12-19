const $ = (id) => document.getElementById(id);
const C = window.AiCore;
const WEB_URL = /^https?:\/\//i;
const lf = (s) => s.replace(/\r\n/g, '\n');

// Supported sites live in sites.js (shared with VS Code and the injected page script).
const { SITES, siteFor } = window.ConduitSites;
const host = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};
const siteOf = (u) => siteFor(u);

const PROTOCOL = `You are an autonomous coding agent inside the user's project folder. You cannot see any file unless you request it. A program executes every reply of yours, so reply ONLY in this format.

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
@@GREP regex [glob]    case-insensitive search, e.g. @@GREP def main *.py
@@DONE summary         the task is finished
@@ANSWER text          multi-line answer/explanation shown directly in chat (ends the turn; must be the last command)
(There is no shell: you cannot run commands or tests. Tell the user in @@DONE what they should run.)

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
- After edits you get the outcome. Fix failed edits, then finish with @@DONE.`;

const PROTOCOL_PLAN = `You are a helpful AI software architect & coding assistant in PLAN (read-only) mode. You MUST NOT edit any files or output SEARCH/REPLACE blocks.
A program executes your replies, so reply ONLY in this format.

FORMAT (strict): ONE code block (triple backticks) whose lines are, in order:
@@BEGIN <n>
<optional "# " short comment>
<optional read-only commands OR @@ANSWER followed by your full multi-line answer/plan>
@@END <n>
<n> is the message id given at the end of each message. Write nothing outside the code block.

READ-ONLY COMMANDS (only if a project folder is provided):
@@READ path            read a file
@@READ path 120-200    read a line range
@@LIST dir             list a directory ("." = project root)
@@GREP regex [glob]    case-insensitive search

ANSWERING:
When ready to answer the user's question or present a plan, write:
@@ANSWER
<your complete, clear, structured answer or plan in the same language as the user (markdown allowed, but no triple backticks)>

RULES:
- Never edit files in Plan mode.
- If the question is general (no codebase inspection needed), reply directly with @@ANSWER.
- If codebase context helps, use READ/LIST/GREP first, then reply with @@ANSWER.`;

const SLASH = [
  ['/new', 'Clear the session'],
  ['/build', 'Build mode: explore + edit files'],
  ['/plan', 'Plan mode: read-only Q&A'],
  ['/ask', 'Review edits before applying'],
  ['/auto', 'Apply edits automatically'],
  ['/files', 'Open the file explorer'],
  ['/revert', 'Undo the last applied batch'],
  ['/settings', 'Open settings'],
];

let fsx = null;
let files = []; // cached project file paths for @mentions
let running = false;
let cancelled = false;
let seq = 0;
let pending = new Map(); // path -> {orig, next, isNew, eol}
let failed = [];
const history = [];
let waiter = null;
let appliedLog = [];
let folderAction = null;
let tabState = { tab: null, access: false };

const S = { mode: 'ask', agentMode: 'build', maxSteps: 25, timeout: 0, inputSel: '', sendSel: '', task: '' };

// Compact project map: one line per file with its top-level declarations, inside a small budget.
const SYM_EXT = /\.(m?[jt]sx?|cjs|py|cs|java|kt|go|rs|php|rb)$/i;
async function projectSymbols(fsx, budget = 5000, maxFiles = 200) {
  const lines = [];
  let size = 0;
  let n = 0;
  await fsx.walk(async (p, h) => {
    if (size > budget || n >= maxFiles) return;
    if (!SYM_EXT.test(p)) return;
    try {
      const f = await h.getFile();
      if (f.size > 400000) return;
      const t = await f.text();
      if (t.includes('\u0000')) return;
      const sy = C.symbolsFor(p, t);
      if (!sy.length) return;
      n++;
      const line = `${p}: ${sy.slice(0, 20).join(', ')}`;
      lines.push(line);
      size += line.length;
    } catch {}
  });
  return lines.length ? `\nKEY SYMBOLS (top-level declarations - read a file for the full source):\n${lines.join('\n')}` : '';
}

// ---------- feed ----------
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function md(src) {
  const out = [];
  const parts = src.split(/^```[^\n]*\n?/m);
  parts.forEach((part, i) => {
    if (i % 2) return out.push(`<pre><code>${esc(part.replace(/\n$/, ''))}</code></pre>`);
    let list = false;
    for (const block of part.split(/\n{2,}/)) {
      const lines = block.split('\n').filter((l) => l.trim());
      if (!lines.length) continue;
      const inline = (t) =>
        esc(t)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
        out.push('<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, ''))}</li>`).join('') + '</ul>');
        list = true;
      } else if (/^#{1,4}\s/.test(lines[0]) && lines.length === 1) out.push(`<h4>${inline(lines[0].replace(/^#+\s*/, ''))}</h4>`);
      else out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
    }
    return list;
  });
  return out.join('');
}

function log(v, bad, kind) {
  const d = document.createElement('div');
  if (kind === 'user') (d.className = 'msg-user'), (d.textContent = v);
  else if (kind === 'ai-reply') (d.className = 'msg-ai'), (d.innerHTML = md(v));
  else if (bad) (d.className = 'line line-err'), (d.textContent = v);
  else if (v.startsWith('=== ')) (d.className = 'divider'), (d.textContent = v.replace(/^=+\s*/, ''));
  else if (v.startsWith('AI: ')) (d.className = 'line line-note'), (d.textContent = v.slice(4));
  else if (v.startsWith('> ')) {
    d.className = 'line line-tool';
    const [c, ...rest] = v.slice(2).split(' ');
    const k = document.createElement('span');
    k.className = 'cmd';
    k.textContent = c.toLowerCase();
    const t = document.createElement('span');
    t.textContent = rest.join(' ');
    d.append(k, t);
  } else if (/^(APPLIED|DONE|REVERTED)/.test(v)) (d.className = 'line line-ok'), (d.textContent = v.replace(/^APPLIED:\s*/, 'applied ').replace(/^DONE:\s*/, ''));
  else (d.className = 'line'), (d.textContent = v);
  const l = $('log');
  l.appendChild(d);
  document.body.classList.add('has-messages');
  while (l.childNodes.length > 400) l.removeChild(l.firstChild);
  $('feed').scrollTop = $('feed').scrollHeight;
}
const setStatus = (s) => ($('st').textContent = s || (running ? 'Working…' : 'Ready'));

function newSession() {
  if (running) return;
  $('log').textContent = '';
  pending = new Map();
  failed = [];
  document.body.classList.remove('has-messages');
  render();
}

function miniDiff(a, b) {
  const A = a ? a.split('\n') : [];
  const B = b ? b.split('\n') : [];
  let i = 0;
  while (i < A.length && i < B.length && A[i] === B[i]) i++;
  let j = 0;
  while (j < A.length - i && j < B.length - i && A[A.length - 1 - j] === B[B.length - 1 - j]) j++;
  const out = [];
  for (let k = Math.max(0, i - 2); k < i; k++) out.push(['ctx', '  ' + A[k]]);
  for (let k = i; k < A.length - j; k++) out.push(['del', '- ' + A[k]]);
  for (let k = i; k < B.length - j; k++) out.push(['add', '+ ' + B[k]]);
  for (let k = A.length - j; k < Math.min(A.length, A.length - j + 2); k++) out.push(['ctx', '  ' + A[k]]);
  return out.slice(0, 300);
}

function render() {
  const l = $('list');
  l.textContent = '';
  for (const [p, it] of pending) {
    const box = document.createElement('div');
    box.className = 'file';
    const row = document.createElement('div');
    row.className = 'row';
    const s = document.createElement('b');
    s.innerHTML = `<span class="${it.isNew ? 'n' : 'm'}">${it.isNew ? 'A' : 'M'}</span> ${esc(p)}`;
    const bs = document.createElement('span');
    for (const [lab, cls, fn] of [
      ['Reject', 'ghost sm', () => (pending.delete(p), render(), settle())],
      ['Apply', 'primary sm', () => applyPaths([p])],
    ]) {
      const b = document.createElement('button');
      b.className = cls;
      b.textContent = lab;
      b.onclick = fn;
      bs.appendChild(b);
    }
    row.append(s, bs);
    const pre = document.createElement('div');
    pre.className = 'diff';
    for (const [c, t] of miniDiff(it.orig, it.next)) {
      const d = document.createElement('div');
      d.className = c;
      d.textContent = t;
      pre.appendChild(d);
    }
    box.append(row, pre);
    l.appendChild(box);
  }
  const f = $('fails');
  f.textContent = '';
  for (const x of failed) {
    const d = document.createElement('div');
    d.className = 'fail';
    d.textContent = 'FAILED ' + x.path + ': ' + x.err;
    f.appendChild(d);
  }
  document.body.classList.toggle('is-running', running);
  document.body.classList.toggle('has-pending', pending.size > 0);
  document.body.classList.toggle('has-fails', failed.length > 0);
  updateSend();
  if (pending.size || failed.length) $('feed').scrollTop = $('feed').scrollHeight;
}

function updateSend() {
  const b = $('send');
  b.classList.toggle('ready', !running && !!$('task').value.trim());
  b.title = running ? 'Stop' : 'Send (Enter)';
}

function settle() {
  if (!pending.size && waiter) {
    const w = waiter;
    waiter = null;
    w();
  }
}
const waitPending = () => (pending.size ? new Promise((r) => (waiter = r)) : Promise.resolve());

// ---------- menus ----------
function openMenu(anchor, items) {
  const m = $('menu');
  m.textContent = '';
  for (const it of items) {
    if (it === '-') {
      m.appendChild(Object.assign(document.createElement('div'), { className: 'sep' }));
      continue;
    }
    if (it.head) {
      m.appendChild(Object.assign(document.createElement('div'), { className: 'head', textContent: it.head }));
      continue;
    }
    const b = document.createElement('button');
    b.className = 'item';
    b.innerHTML = `<span class="check">${it.on ? '✓' : ''}</span><span>${esc(it.label)}</span>${it.sub ? `<span class="sub">${esc(it.sub)}</span>` : ''}`;
    b.onclick = (e) => {
      e.stopPropagation();
      closeMenu();
      it.fn();
    };
    m.appendChild(b);
  }
  const wrap = document.querySelector('.composer-wrap').getBoundingClientRect();
  const r = anchor.getBoundingClientRect();
  m.classList.add('open');
  m.style.left = Math.max(10, Math.min(r.left - wrap.left, wrap.width - m.offsetWidth - 10)) + 'px';
  m.style.bottom = wrap.bottom - r.top + 4 + 'px';
}
const closeMenu = () => $('menu').classList.remove('open');

function setAgentMode(m) {
  S.agentMode = m === 'plan' ? 'plan' : 'build';
  $('agentLabel').textContent = S.agentMode === 'plan' ? 'Plan' : 'Build';
  $('agentLabel').style.color = S.agentMode === 'plan' ? 'var(--blue)' : '';
  save();
  render();
}
function setApproval(m) {
  S.mode = m === 'auto' ? 'auto' : 'ask';
  $('approvalLabel').textContent = S.mode === 'auto' ? 'Auto' : 'Ask';
  $('approvalSub').textContent = S.mode === 'auto' ? 'apply' : 'review';
  save();
}

// ---------- folder handle ----------
const idb = () =>
  new Promise((res, rej) => {
    const r = indexedDB.open('aidiff', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('h');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
async function idbGet(k) {
  const d = await idb();
  return new Promise((res) => {
    const q = d.transaction('h').objectStore('h').get(k);
    q.onsuccess = () => res(q.result);
    q.onerror = () => res(undefined);
  });
}
async function idbSet(k, v) {
  const d = await idb();
  return new Promise((res) => {
    const t = d.transaction('h', 'readwrite');
    t.objectStore('h').put(v, k);
    t.oncomplete = res;
  });
}

function setFolderLabel(text, empty) {
  $('folder').textContent = text;
  $('folderChip').classList.toggle('empty', !!empty);
}

async function indexFiles() {
  const out = [];
  try {
    await fsx.walk(async (p) => out.push(p), fsx.h, '', { n: 5000 });
  } catch {}
  files = out.sort();
}

function useHandle(h) {
  fsx = new ProjectFS(h);
  setFolderLabel(h.name);
  folderAction = null;
  indexFiles();
  if ($('explorer').classList.contains('open')) loadTree();
  render();
}

async function pickFolder() {
  try {
    const h = await showDirectoryPicker({ mode: 'readwrite' });
    await idbSet('dir', h);
    useHandle(h);
  } catch (e) {
    if (e.name !== 'AbortError') log('Folder: ' + e.message, true);
  }
}

async function restoreFolder() {
  const h = await idbGet('dir');
  if (!h) return setFolderLabel('Select folder', true);
  try {
    if ((await h.queryPermission({ mode: 'readwrite' })) === 'granted') return useHandle(h);
  } catch {}
  setFolderLabel(h.name + ' · reconnect', true);
  folderAction = async () => {
    try {
      if ((await h.requestPermission({ mode: 'readwrite' })) === 'granted') useHandle(h);
    } catch (e) {
      log('Reconnect failed: ' + e.message, true);
    }
  };
}

function folderMenu() {
  if (folderAction) return folderAction();
  if (!fsx) return pickFolder();
  openMenu($('folderChip'), [
    { head: fsx.h.name },
    { label: 'Browse files', sub: '/files', fn: openExplorer },
    { label: 'Change folder…', fn: pickFolder },
  ]);
}

// ---------- active web AI tab ----------
async function hasAccess(url) {
  try {
    return await chrome.permissions.contains({ origins: [new URL(url).origin + '/*'] });
  } catch {
    return false;
  }
}

async function getTab() {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const known = new Set(SITES.flatMap((s) => s.hosts));
  // known AI page, or a custom site the user explicitly allowed (not e.g. a github.com repo page)
  const usable = async (t) => WEB_URL.test(t.url || '') && (siteOf(t.url) || (!known.has(host(t.url)) && (await hasAccess(t.url))));
  if (active && (await usable(active))) return active;
  const ts = (await chrome.tabs.query({})).filter((t) => WEB_URL.test(t.url || '') && siteOf(t.url));
  if (ts.length) return ts.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (active && WEB_URL.test(active.url || '') && !known.has(host(active.url))) return active; // unknown site, may need a grant
  throw new Error('Open an AI chat site (ChatGPT, Claude, Gemini…) in this window first.');
}

async function checkTab() {
  const pill = $('tabpill');
  try {
    const t = await getTab();
    const access = await hasAccess(t.url);
    tabState = { tab: t, access };
    const s = siteOf(t.url);
    $('tabinfo').textContent = access ? (s ? s.name : host(t.url)) : 'Allow ' + host(t.url);
    pill.className = 'chip ' + (access ? 'ok' : 'warn');
    pill.title = t.title || '';
  } catch {
    tabState = { tab: null, access: false };
    $('tabinfo').textContent = 'No AI tab';
    pill.className = 'chip';
  }
}

async function grantCurrent() {
  if (!tabState.tab) return;
  try {
    const ok = await chrome.permissions.request({ origins: [new URL(tabState.tab.url).origin + '/*'] });
    if (!ok) log('Access not granted for ' + host(tabState.tab.url), true);
  } catch (e) {
    log('Permission error: ' + e.message, true);
  }
  checkTab();
}

function siteMenu() {
  const items = [];
  if (tabState.tab && !tabState.access) items.push({ label: 'Allow Conduit on ' + host(tabState.tab.url), fn: grantCurrent }, '-');
  const cur = tabState.tab && siteOf(tabState.tab.url);
  let g = '';
  for (const s of SITES) {
    if (s.g !== g) items.push({ head: (g = s.g) });
    items.push({ label: s.name, on: cur === s, fn: () => chrome.tabs.create({ url: s.url }) });
  }
  openMenu($('tabpill'), items);
}

async function ask(body) {
  const id = ++seq;
  if (body.length > 60000) body = body.slice(0, 60000) + '\n...[message truncated]';
  const text = `${body}\n\n[Message id ${id}] Finish your code block with the line @@END ${id} (and start it with @@BEGIN ${id}).`;
  const tab = await getTab();
  if (!(await hasAccess(tab.url))) throw new Error(`Conduit has no access to ${host(tab.url)}. Click the site chip below → Allow.`);
  const target = { tabId: tab.id };
  await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['sites.js', 'page.js'] });
  const [r] = await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    func: (job, o) => window.__aidiff.sendAll(job, o),
    args: [{ id, text, timeoutMs: S.timeout * 1000 }, { inputSel: S.inputSel, sendSel: S.sendSel }],
  });
  const v = r && r.result;
  if (!v || !v.ok) throw new Error(((v && v.err) || 'no result from the AI tab') + (v && v.tail ? '\n…' + v.tail : ''));
  return v.text;
}

async function abortTab() {
  try {
    const tab = await getTab();
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => window.__aidiff && (window.__aidiff.aborted = true) });
  } catch {}
}

// ---------- tools ----------
const clip = (s, n = 20000) => (s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s);

async function doRead(a) {
  const m = a.match(/^(.*?)(?:\s+(\d+)\s*-\s*(\d+))?$/);
  const p = m[1].trim().replace(/^["'`]|["'`]$/g, '');
  const L = lf(await fsx.read(p)).split('\n');
  let s = 1;
  let e = L.length;
  if (m[2]) (s = Math.max(1, +m[2])), (e = Math.min(+m[3], L.length));
  return `--- READ ${p} (lines ${s}-${e} of ${L.length}) ---\n${clip(L.slice(s - 1, e).join('\n'))}\n--- END ---`;
}

async function doGrep(a) {
  const tk = a.trim().split(/\s+/);
  let glob = '';
  if (tk.length > 1 && /[*/]|^\*?\.\w+$/.test(tk[tk.length - 1])) glob = tk.pop();
  const hits = await fsx.grep(tk.join(' '), glob);
  return `--- GREP ${a} (${hits.length} hits) ---\n` + hits.join('\n');
}

async function runAct(a) {
  if (a.c === 'READ') return doRead(a.a);
  if (a.c === 'LIST') return `--- LIST ${a.a || '.'} ---\n` + (await fsx.list(a.a || '.')).slice(0, 300).join('\n');
  if (a.c === 'GREP') return doGrep(a.a);
  if (a.c === 'RUN') return `--- RUN ${a.a} ---\nNot available: there is no shell in browser mode. Mention it in @@DONE for the user to run.`;
  return '';
}

// ---------- edits ----------
async function ingest(body) {
  pending = new Map();
  failed = [];
  const groups = new Map();
  for (const b of C.parse(body)) {
    if (!groups.has(b.path)) groups.set(b.path, []);
    groups.get(b.path).push(b);
  }
  for (let [p, bs] of groups) {
    try {
      fsx.split(p);
    } catch (e) {
      bs.forEach((b) => failed.push({ ...b, err: e.message }));
      continue;
    }
    let exists = await fsx.exists(p);
    if (!exists && bs.some((b) => b.search.trim())) {
      const f = await fsx.findByName(p.split('/').pop());
      if (f.length === 1) (p = f[0]), (exists = true);
    }
    let raw = '';
    if (exists) {
      try {
        raw = await fsx.read(p);
      } catch (e) {
        bs.forEach((b) => failed.push({ ...b, err: e.message }));
        continue;
      }
    }
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const orig = lf(raw);
    let cur = orig;
    for (const b of bs) {
      const x = C.applyBlock(cur, b, exists);
      if (x.ok) cur = x.text;
      else failed.push({ ...b, err: x.err });
    }
    if (cur !== orig) pending.set(p, { orig, next: cur, isNew: !exists, eol });
  }
  render();
  return pending.size;
}

async function applyPaths(paths) {
  const batch = [];
  for (const p of paths) {
    const it = pending.get(p);
    if (!it) continue;
    try {
      await fsx.write(p, it.next.replace(/\n/g, it.eol));
      batch.push({ path: p, orig: it.isNew ? null : it.orig.replace(/\n/g, it.eol) });
      pending.delete(p);
      appliedLog.push(p);
      if (it.isNew && !files.includes(p)) files.push(p);
      log('APPLIED: ' + p);
    } catch (e) {
      log('Write failed ' + p + ': ' + e.message, true);
    }
  }
  if (batch.length) history.push(batch);
  render();
  settle();
}

async function revert() {
  const b = history.pop();
  if (!b) return log('Nothing to revert.', true);
  for (const it of b.slice().reverse()) {
    try {
      if (it.orig === null) await fsx.remove(it.path);
      else await fsx.write(it.path, it.orig);
    } catch (e) {
      log('Revert error: ' + e.message, true);
    }
  }
  log('REVERTED last batch');
}

async function doEdits(body) {
  await ingest(body);
  const snap = [...pending.keys()];
  appliedLog = [];
  if (pending.size) {
    if (S.mode === 'auto') await applyPaths([...pending.keys()]);
    else {
      setStatus('Review the edits');
      await waitPending();
    }
  }
  const out = [`--- EDITS ---\nApplied: ${appliedLog.join(', ') || 'none'}`];
  const rej = snap.filter((x) => !appliedLog.includes(x));
  if (rej.length) out.push('Rejected by user: ' + rej.join(', '));
  for (const f of failed) out.push(`FAILED edit block for ${f.path}: ${f.err}. Use @@READ to see the current text, then resend with exact lines.`);
  return out.join('\n');
}

// ---------- support ----------
function renderSupport(amount) {
  const S_ = window.ConduitSupport;
  const c = (S_ && S_.config) || {};
  $('ppBox').hidden = !c.promptpayId;
  if (c.promptpayId) {
    $('ppQr').innerHTML = S_.qrSvg(S_.promptpayPayload(c.promptpayId, amount || 0));
    $('ppName').textContent = c.promptpayName || '';
  }
  $('gumroadBtn').hidden = !c.gumroadUrl;
  $('kofiBtn').hidden = !c.kofiUrl;
  $('contactBtn').hidden = !c.contactUrl;
  $('supportEmpty').hidden = !!(c.promptpayId || c.gumroadUrl || c.kofiUrl);
}

// ---------- @mentions ----------
async function mentionContext(task) {
  if (!fsx) return '';
  const set = new Set(files);
  const ps = [...new Set([...task.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1].replace(/[.,;:!?)]+$/, '')))].filter((p) => set.has(p));
  const out = [];
  for (const p of ps.slice(0, 8)) {
    try {
      out.push(`=== FILE: ${p} ===\n${clip(lf(await fsx.read(p)), 15000)}\n=== END FILE ===`);
    } catch {}
  }
  return out.length ? `\n\nFILES ATTACHED BY THE USER (already read for you):\n${out.join('\n\n')}` : '';
}

// ---------- agent ----------
async function runAgent() {
  const isPlan = S.agentMode === 'plan';
  if (running) return;
  const task = $('task').value.trim();
  if (!task) return;
  if (task.startsWith('/') && runSlash(task)) return;
  if (!isPlan && !fsx) {
    $('folderChip').classList.remove('flash');
    void $('folderChip').offsetWidth;
    $('folderChip').classList.add('flash');
    return log('Select a project folder first (chip below), or switch to Plan mode for questions only.', true);
  }
  $('task').value = '';
  autosize();
  save();
  running = true;
  cancelled = false;
  render();
  try {
    log(task, false, 'user');
    const projInfo = fsx ? `\n\nPROJECT: ${fsx.h.name}\nTREE:\n${(await fsx.tree()).join('\n')}${await projectSymbols(fsx)}` : '\n\nPROJECT: (none attached)';
    const attached = await mentionContext(task);
    let msg = isPlan
      ? PROTOCOL_PLAN + `${projInfo}${attached}\n\nUSER QUESTION / PLANNING REQUEST:\n${task}\n\nExplore files if needed, or reply directly with @@ANSWER.`
      : PROTOCOL + `${projInfo}${attached}\n\nTASK:\n${task}\n\nStart by exploring with commands, edit directly if you already know what to change, or use @@ANSWER for Q&A.`;
    let bad = 0;
    for (let step = 1; step <= S.maxSteps && !cancelled; step++) {
      setStatus(`step ${step}/${S.maxSteps} · waiting for AI`);
      const r = await ask(msg);
      if (cancelled) break;
      const p = C.parseReply(r);
      p.notes.forEach((n) => log('AI: ' + n));
      if (p.answer !== null) {
        if (!isPlan && p.edits.length) await doEdits(r);
        log(p.answer, false, 'ai-reply');
        break;
      }
      if (!p.acts.length && (!p.edits.length || isPlan) && p.done === null) {
        if (isPlan && r.trim()) {
          log(r.trim(), false, 'ai-reply');
          break;
        }
        if (++bad > 2) throw new Error('AI did not follow the format:\n' + r.slice(0, 300));
        msg = isPlan
          ? 'Reply ONLY in the required format: one code block with @@BEGIN/@@END and either read-only commands or @@ANSWER followed by your response.'
          : 'Your last reply had no valid commands. Reply ONLY in the required format: one code block with @@BEGIN/@@END, commands and edit blocks.';
        continue;
      }
      bad = 0;
      const res = [];
      for (const a of p.acts) {
        if (cancelled) break;
        if (!fsx) {
          res.push(`--- ${a.c} ${a.a} ---\nNo project folder selected.`);
          continue;
        }
        setStatus(`step ${step} · ${a.c.toLowerCase()} ${a.a}`);
        log(`> ${a.c} ${a.a}`);
        try {
          res.push(await runAct(a));
        } catch (e) {
          res.push(`--- ${a.c} ${a.a} ---\nERROR: ${e.message}`);
        }
      }
      if (!isPlan && p.edits.length && !cancelled) res.push(await doEdits(r));
      if (p.done !== null) {
        log(isPlan ? p.done : 'DONE: ' + p.done, false, isPlan ? 'ai-reply' : undefined);
        break;
      }
      msg = 'RESULTS:\n' + res.join('\n\n');
    }
    if (!cancelled && !isPlan) log('=== finished');
  } catch (e) {
    log(cancelled ? 'Stopped.' : 'ERROR: ' + e.message, !cancelled);
  } finally {
    running = false;
    cancelled = false;
    setStatus('');
    render();
  }
}

function stop() {
  if (!running) return;
  cancelled = true;
  abortTab();
  pending = new Map();
  render();
  settle();
}

function runSlash(t) {
  const cmd = t.split(/\s+/)[0].toLowerCase();
  const map = {
    '/new': newSession,
    '/build': () => setAgentMode('build'),
    '/plan': () => setAgentMode('plan'),
    '/ask': () => setApproval('ask'),
    '/auto': () => setApproval('auto'),
    '/files': openExplorer,
    '/revert': revert,
    '/settings': () => openSheet('settingsDrawer'),
  };
  if (!map[cmd]) return false;
  $('task').value = '';
  autosize();
  save();
  map[cmd]();
  return true;
}

// ---------- composer popup (/ and @) ----------
let pop = { items: [], sel: 0, kind: '', start: 0 };
function closePop() {
  $('mention').classList.remove('open');
  pop.items = [];
}
function showPop(kind, items, start) {
  pop = { items, sel: 0, kind, start };
  const m = $('mention');
  m.textContent = '';
  if (!items.length) return closePop();
  m.appendChild(Object.assign(document.createElement('div'), { className: 'head', textContent: kind === '@' ? 'Files' : 'Commands' }));
  items.forEach((it, i) => {
    const b = document.createElement('div');
    b.className = 'item' + (i === 0 ? ' sel' : '');
    b.innerHTML = kind === '@' ? `<span class="k">@</span><span>${esc(it)}</span>` : `<span class="k">${esc(it[0])}</span><span class="sub">${esc(it[1])}</span>`;
    b.onmousedown = (e) => {
      e.preventDefault();
      pop.sel = i;
      pickPop();
    };
    m.appendChild(b);
  });
  m.classList.add('open');
}
function pickPop() {
  const it = pop.items[pop.sel];
  if (it === undefined) return;
  const ta = $('task');
  const pos = ta.selectionStart;
  if (pop.kind === '@') {
    ta.value = ta.value.slice(0, pop.start) + '@' + it + ' ' + ta.value.slice(pos);
    ta.selectionStart = ta.selectionEnd = pop.start + it.length + 2;
  } else {
    ta.value = it[0] + ' ';
    closePop();
    autosize();
    save();
    runAgent();
    return;
  }
  closePop();
  autosize();
  save();
  ta.focus();
}
function onComposerInput() {
  const ta = $('task');
  const before = ta.value.slice(0, ta.selectionStart);
  const at = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (at && fsx) {
    const q = at[1].toLowerCase();
    const start = before.length - at[1].length - 1;
    const hits = files.filter((f) => f.toLowerCase().includes(q));
    hits.sort((a, b) => (a.split('/').pop().toLowerCase().startsWith(q) ? 0 : 1) - (b.split('/').pop().toLowerCase().startsWith(q) ? 0 : 1) || a.length - b.length);
    return showPop('@', hits.slice(0, 30), start);
  }
  if (/^\/\S*$/.test(ta.value)) return showPop('/', SLASH.filter((s) => s[0].startsWith(ta.value.toLowerCase())), 0);
  closePop();
}
function autosize() {
  const ta = $('task');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
  updateSend();
}

// ---------- sheets / explorer ----------
function openSheet(id) {
  for (const s of document.querySelectorAll('.sheet')) if (s.id !== id) s.classList.remove('open');
  $(id).classList.add('open');
}
const closeSheet = (id) => $(id).classList.remove('open');

const ICON_DIR = '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_FILE = '<svg viewBox="0 0 24 24"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></svg>';
let previewPath = '';

function openExplorer() {
  if (!fsx) return folderMenu();
  openSheet('explorer');
  loadTree();
  $('fileFilter').focus();
}

async function loadTree() {
  const t = $('tree');
  t.textContent = '';
  if (!fsx) return (t.innerHTML = '<div class="empty">No folder selected.</div>');
  const q = $('fileFilter').value.trim().toLowerCase();
  if (q) {
    const hits = files.filter((f) => f.toLowerCase().includes(q)).slice(0, 300);
    if (!hits.length) t.innerHTML = '<div class="empty">No matches.</div>';
    for (const f of hits) t.appendChild(node(f, f, 0, false));
    return;
  }
  await addDir(t, '.', 0);
}

function node(path, label, depth, isDir) {
  const d = document.createElement('div');
  d.className = 'node' + (isDir ? ' dir' : '') + (path === previewPath ? ' active' : '');
  d.style.paddingLeft = 10 + depth * 14 + 'px';
  d.innerHTML = (isDir ? ICON_DIR : ICON_FILE) + `<span>${esc(label)}</span>`;
  if (!isDir) d.onclick = () => openPreview(path);
  return d;
}

async function addDir(container, dir, depth) {
  let es = [];
  try {
    es = await fsx.list(dir);
  } catch (e) {
    return container.appendChild(Object.assign(document.createElement('div'), { className: 'empty', textContent: e.message }));
  }
  es.sort((a, b) => b.endsWith('/') - a.endsWith('/') || a.localeCompare(b));
  for (const e of es) {
    const isDir = e.endsWith('/');
    const name = e.replace(/\/$/, '');
    const p = dir === '.' ? name : dir + '/' + name;
    const n = node(p, name, depth, isDir);
    container.appendChild(n);
    if (isDir) {
      const kids = document.createElement('div');
      kids.hidden = true;
      container.appendChild(kids);
      let loaded = false;
      n.onclick = async () => {
        kids.hidden = !kids.hidden;
        if (!loaded) (loaded = true), await addDir(kids, p, depth + 1);
      };
    }
  }
}

async function openPreview(p) {
  previewPath = p;
  document.querySelectorAll('.tree .node').forEach((n) => n.classList.toggle('active', n.textContent === p || n.textContent === p.split('/').pop()));
  $('previewPath').textContent = p;
  const code = $('previewCode');
  code.textContent = '';
  try {
    const L = lf(await fsx.read(p)).split('\n').slice(0, 3000);
    const frag = document.createDocumentFragment();
    for (const l of L) frag.appendChild(Object.assign(document.createElement('div'), { textContent: l || ' ' }));
    code.appendChild(frag);
  } catch (e) {
    code.textContent = e.message;
  }
  $('preview').classList.add('open');
}

function mentionPath(p) {
  const ta = $('task');
  const v = ta.value;
  ta.value = v + (v && !/\s$/.test(v) ? ' ' : '') + '@' + p + ' ';
  closeSheet('explorer');
  autosize();
  save();
  ta.focus();
}

// ---------- init ----------
async function save() {
  S.maxSteps = +$('maxSteps').value || 25;
  const tv = +$('timeout').value;
  S.timeout = isNaN(tv) ? 0 : Math.max(0, tv);
  S.inputSel = $('inputSel').value.trim();
  S.sendSel = $('sendSel').value.trim();
  S.task = $('task').value;
  await chrome.storage.local.set({ S });
}

(async () => {
  const st = (await chrome.storage.local.get({ S })).S;
  Object.assign(S, st);
  $('maxSteps').value = S.maxSteps;
  $('timeout').value = S.timeout;
  $('inputSel').value = S.inputSel;
  $('sendSel').value = S.sendSel;
  $('task').value = S.task || '';
  setAgentMode(S.agentMode);
  setApproval(S.mode);
  autosize();

  for (const id of ['maxSteps', 'timeout', 'inputSel', 'sendSel']) $(id).addEventListener('change', save);
  const ta = $('task');
  ta.addEventListener('input', () => (autosize(), onComposerInput(), save()));
  ta.addEventListener('click', onComposerInput);
  ta.addEventListener('blur', () => setTimeout(closePop, 120));
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ($('mention').classList.contains('open') && pop.items.length) {
      const n = pop.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        pop.sel = (pop.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        [...$('mention').querySelectorAll('.item')].forEach((x, i) => x.classList.toggle('sel', i === pop.sel));
        $('mention').querySelectorAll('.item')[pop.sel].scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') return e.preventDefault(), pickPop();
      if (e.key === 'Escape') return e.preventDefault(), closePop();
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!running) runAgent();
    }
  });

  $('send').onclick = () => (running ? stop() : runAgent());
  $('plusBtn').onclick = () => {
    if (!fsx) return folderMenu();
    const v = ta.value;
    ta.value = v + (v && !/\s$/.test(v) ? ' @' : '@');
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    onComposerInput();
  };
  $('agentBtn').onclick = (e) => {
    e.stopPropagation();
    openMenu($('agentBtn'), [
      { label: 'Build', sub: 'explore + edit', on: S.agentMode === 'build', fn: () => setAgentMode('build') },
      { label: 'Plan', sub: 'read-only Q&A', on: S.agentMode === 'plan', fn: () => setAgentMode('plan') },
    ]);
  };
  $('approvalBtn').onclick = (e) => {
    e.stopPropagation();
    openMenu($('approvalBtn'), [
      { label: 'Ask', sub: 'review each edit', on: S.mode === 'ask', fn: () => setApproval('ask') },
      { label: 'Auto', sub: 'apply immediately', on: S.mode === 'auto', fn: () => setApproval('auto') },
    ]);
  };
  $('folderChip').onclick = (e) => (e.stopPropagation(), folderMenu());
  $('tabpill').onclick = (e) => (e.stopPropagation(), siteMenu());
  document.addEventListener('click', (e) => !$('menu').contains(e.target) && closeMenu());
  document.addEventListener('keydown', (e) => e.key === 'Escape' && (closeMenu(), closeSheet('explorer'), closeSheet('settingsDrawer'), closeSheet('supportSheet')));

  $('newChat').onclick = newSession;
  $('explorerBtn').onclick = () => ($('explorer').classList.contains('open') ? closeSheet('explorer') : openExplorer());
  $('explorerClose').onclick = () => closeSheet('explorer');
  $('fileFilter').addEventListener('input', loadTree);
  $('previewClose').onclick = () => ($('preview').classList.remove('open'), (previewPath = ''));
  $('previewMention').onclick = () => previewPath && mentionPath(previewPath);
  $('toggleSettings').onclick = () => ($('settingsDrawer').classList.contains('open') ? closeSheet('settingsDrawer') : openSheet('settingsDrawer'));
  $('settingsClose').onclick = () => closeSheet('settingsDrawer');
  $('supportPill').onclick = () => (renderSupport(0), openSheet('supportSheet'));
  $('supportClose').onclick = () => closeSheet('supportSheet');
  for (const b of document.querySelectorAll('#ppAmounts button'))
    b.onclick = () => {
      document.querySelectorAll('#ppAmounts button').forEach((x) => x.classList.toggle('on', x === b));
      renderSupport(+b.dataset.a);
    };
  const sup = (window.ConduitSupport && window.ConduitSupport.config) || {};
  $('gumroadBtn').onclick = () => sup.gumroadUrl && chrome.tabs.create({ url: sup.gumroadUrl });
  $('kofiBtn').onclick = () => sup.kofiUrl && chrome.tabs.create({ url: sup.kofiUrl });
  $('contactBtn').onclick = () => sup.contactUrl && chrome.tabs.create({ url: sup.contactUrl });
  $('revert').onclick = revert;
  for (const b of document.querySelectorAll('.suggest button'))
    b.onclick = () => {
      ta.value = b.dataset.q;
      autosize();
      save();
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    };

  $('all').onclick = () => applyPaths([...pending.keys()]);
  $('reject').onclick = () => ((pending = new Map()), render(), settle());

  render();
  restoreFolder();
  checkTab();
  setInterval(checkTab, 2500);
  chrome.tabs.onActivated.addListener(checkTab);
  chrome.permissions.onAdded.addListener(checkTab);
  ta.focus();
})();
