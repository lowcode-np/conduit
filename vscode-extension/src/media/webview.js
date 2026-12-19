/* Conduit VS Code webview — UI only; all work happens in extension.js */
const vs = acquireVsCodeApi();
const $ = (i) => document.getElementById(i);
const send = (t, v) => vs.postMessage({ t, v });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let st = { running: false, pending: [], failed: [], mode: 'ask', agentMode: 'build', sites: [] };
let files = [];
let filesAt = 0;

const SLASH = [
  ['/new', 'Clear the session'],
  ['/build', 'Build mode: explore + edit + run'],
  ['/plan', 'Plan mode: read-only Q&A'],
  ['/ask', 'Review edits before applying'],
  ['/auto', 'Apply edits automatically'],
  ['/browser', 'Show / hide the AI chat'],
  ['/test', 'Test the browser connection'],
  ['/revert', 'Undo the last applied batch'],
  ['/settings', 'Open settings'],
];

// ---------- feed ----------
function md(src) {
  const out = [];
  src.split(/^```[^\n]*\n?/m).forEach((part, i) => {
    if (i % 2) return out.push(`<pre><code>${esc(part.replace(/\n$/, ''))}</code></pre>`);
    for (const block of part.split(/\n{2,}/)) {
      const lines = block.split('\n').filter((l) => l.trim());
      if (!lines.length) continue;
      const inline = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l)))
        out.push('<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, ''))}</li>`).join('') + '</ul>');
      else if (/^#{1,4}\s/.test(lines[0]) && lines.length === 1) out.push(`<h4>${inline(lines[0].replace(/^#+\s*/, ''))}</h4>`);
      else out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
    }
  });
  return out.join('');
}

function log(v, bad, kind) {
  const d = document.createElement('div');
  if (kind === 'user') (d.className = 'msg-user'), (d.textContent = v);
  else if (kind === 'ai') (d.className = 'msg-ai'), (d.innerHTML = md(v));
  else if (bad) (d.className = 'line line-err'), (d.textContent = v);
  else if (v.startsWith('=== ')) (d.className = 'divider'), (d.textContent = v.replace(/^=+\s*/, ''));
  else if (v.startsWith('AI: ')) (d.className = 'line line-note'), (d.textContent = v.slice(4));
  else if (v.startsWith('> ')) {
    d.className = 'line line-tool';
    const [c, ...rest] = v.slice(2).split(' ');
    const k = document.createElement('span');
    k.className = 'cmd';
    k.textContent = c.toLowerCase().replace(/:$/, '');
    const t = document.createElement('span');
    t.textContent = rest.join(' ');
    d.append(k, t);
  } else if (/^(APPLIED|DONE|REVERTED|Bridge OK)/.test(v))
    (d.className = 'line line-ok'), (d.textContent = v.replace(/^APPLIED:\s*/, 'applied ').replace(/^DONE:\s*/, ''));
  else (d.className = 'line'), (d.textContent = v);
  const l = $('log');
  l.appendChild(d);
  document.body.classList.add('has-messages');
  while (l.childNodes.length > 400) l.removeChild(l.firstChild);
  $('feed').scrollTop = $('feed').scrollHeight;
}

function newSession() {
  if (st.running) return;
  $('log').textContent = '';
  document.body.classList.remove('has-messages');
  send('discard');
}

// ---------- state ----------
function renderState() {
  document.body.classList.toggle('is-running', st.running);
  document.body.classList.toggle('has-pending', st.pending.length > 0);
  document.body.classList.toggle('has-fails', st.failed.length > 0);
  $('st').textContent = st.status || 'Working…';
  $('agentLabel').textContent = st.agentMode === 'plan' ? 'Plan' : 'Build';
  $('agentLabel').style.color = st.agentMode === 'plan' ? 'var(--blue)' : '';
  $('approvalLabel').textContent = st.mode === 'auto' ? 'Auto' : 'Ask';
  $('approvalSub').textContent = st.mode === 'auto' ? 'apply' : 'review';
  $('folder').textContent = st.workspace || 'Open folder';
  $('folderChip').classList.toggle('empty', !st.workspace);
  $('browserBtn').classList.toggle('on', !!st.chat);
  const pill = $('tabpill');
  $('tabinfo').textContent = st.site + (st.browserOk ? '' : ' · ' + (st.browser || 'closed'));
  pill.className = 'chip ' + (st.browserOk ? 'ok' : st.browserUp ? 'warn' : '');
  pill.title = st.browser || '';
  $('watch').classList.toggle('on', !!st.watch);
  $('watch').textContent = st.watch ? 'Clipboard watch: on' : 'Clipboard watch: off';
  const l = $('list');
  l.textContent = '';
  for (const it of st.pending) {
    const box = document.createElement('div');
    box.className = 'file';
    const row = document.createElement('div');
    row.className = 'row';
    const b = document.createElement('b');
    b.innerHTML = `<span class="${it.isNew ? 'n' : 'm'}">${it.isNew ? 'A' : 'M'}</span> ${esc(it.path)}`;
    const bs = document.createElement('span');
    for (const [lab, cls, t] of [
      ['Diff', 'ghost sm', 'diff'],
      ['Reject', 'ghost sm', 'rejectOne'],
      ['Apply', 'primary sm', 'apply'],
    ]) {
      const x = document.createElement('button');
      x.className = cls;
      x.textContent = lab;
      x.onclick = () => send(t, it.id);
      bs.appendChild(x);
    }
    row.append(b, bs);
    box.appendChild(row);
    l.appendChild(box);
  }
  const f = $('fails');
  f.textContent = '';
  for (const x of st.failed) f.appendChild(Object.assign(document.createElement('div'), { className: 'fail', textContent: 'FAILED ' + x.path + ': ' + x.err }));
  updateSend();
}

function updateSend() {
  $('send').classList.toggle('ready', !st.running && !!$('task').value.trim());
  $('send').title = st.running ? 'Stop' : 'Send (Enter)';
}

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

// ---------- composer ----------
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
  if (pop.kind === '@') {
    const pos = ta.selectionStart;
    ta.value = ta.value.slice(0, pop.start) + '@' + it + ' ' + ta.value.slice(pos);
    ta.selectionStart = ta.selectionEnd = pop.start + it.length + 2;
    closePop();
    autosize();
    sync();
    return ta.focus();
  }
  ta.value = it[0];
  closePop();
  submit();
}
function onComposerInput() {
  const ta = $('task');
  const before = ta.value.slice(0, ta.selectionStart);
  const at = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (at) {
    if (Date.now() - filesAt > 15000) (filesAt = Date.now()), send('files');
    const q = at[1].toLowerCase();
    const hits = files.filter((f) => f.toLowerCase().includes(q));
    hits.sort((a, b) => (a.split('/').pop().toLowerCase().startsWith(q) ? 0 : 1) - (b.split('/').pop().toLowerCase().startsWith(q) ? 0 : 1) || a.length - b.length);
    return showPop('@', hits.slice(0, 30), before.length - at[1].length - 1);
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
const sync = () => send('task', $('task').value);

function runSlash(t) {
  const map = {
    '/new': newSession,
    '/build': () => send('agentMode', 'build'),
    '/plan': () => send('agentMode', 'plan'),
    '/ask': () => send('mode', 'ask'),
    '/auto': () => send('mode', 'auto'),
    '/browser': () => send('chatToggle'),
    '/test': () => send('test'),
    '/revert': () => send('revert'),
    '/settings': () => $('settingsDrawer').classList.add('open'),
  };
  const fn = map[t.split(/\s+/)[0].toLowerCase()];
  if (!fn) return false;
  fn();
  return true;
}

function submit() {
  const ta = $('task');
  const v = ta.value.trim();
  if (!v || st.running) return;
  if (v.startsWith('/') && runSlash(v)) {
    ta.value = '';
    autosize();
    return sync();
  }
  send('start', v);
}

// ---------- events ----------
addEventListener('message', (e) => {
  const m = e.data;
  if (m.t === 'log') log(m.v, !m.ok, m.kind);
  else if (m.t === 'files') files = m.v || [];
  else if (m.t === 'clearTask') ($('task').value = ''), autosize();
  else if (m.t === 'state') (st = Object.assign(st, m)), renderState();
});

const ta = $('task');
ta.addEventListener('input', () => (autosize(), onComposerInput(), sync()));
ta.addEventListener('click', onComposerInput);
ta.addEventListener('blur', () => setTimeout(closePop, 120));
ta.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if ($('mention').classList.contains('open') && pop.items.length) {
    const n = pop.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pop.sel = (pop.sel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      const its = $('mention').querySelectorAll('.item');
      its.forEach((x, i) => x.classList.toggle('sel', i === pop.sel));
      its[pop.sel].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') return e.preventDefault(), pickPop();
    if (e.key === 'Escape') return e.preventDefault(), closePop();
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
});
$('send').onclick = () => (st.running ? send('stop') : submit());
$('plusBtn').onclick = () => {
  const v = ta.value;
  ta.value = v + (v && !/\s$/.test(v) ? ' @' : '@');
  ta.focus();
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  onComposerInput();
};
$('agentBtn').onclick = (e) => {
  e.stopPropagation();
  openMenu($('agentBtn'), [
    { label: 'Build', sub: 'explore + edit + run', on: st.agentMode === 'build', fn: () => send('agentMode', 'build') },
    { label: 'Plan', sub: 'read-only Q&A', on: st.agentMode === 'plan', fn: () => send('agentMode', 'plan') },
  ]);
};
$('approvalBtn').onclick = (e) => {
  e.stopPropagation();
  openMenu($('approvalBtn'), [
    { label: 'Ask', sub: 'review each edit', on: st.mode === 'ask', fn: () => send('mode', 'ask') },
    { label: 'Auto', sub: 'apply immediately', on: st.mode === 'auto', fn: () => send('mode', 'auto') },
  ]);
};
$('tabpill').onclick = (e) => {
  e.stopPropagation();
  const items = [
    { label: st.chat ? 'Hide AI chat' : 'Show AI chat', sub: '/browser', fn: () => send('chatToggle') },
    { label: 'Hide AI chat (keeps running)', fn: () => send('hideBrowser') },
    { label: 'Close AI chat', fn: () => send('closeBrowser') },
    { label: 'Test connection', sub: '/test', fn: () => send('test') },
    '-',
  ];
  let g = '';
  for (const s of st.sites || []) {
    if (s.g !== g) items.push({ head: (g = s.g) });
    items.push({ label: s.name, on: s.name === st.site, fn: () => send('site', s.url) });
  }
  items.push('-');
  items.push({ label: 'Custom URL…', fn: () => send('siteCustom') });
  openMenu($('tabpill'), items);
};
document.addEventListener('click', (e) => !$('menu').contains(e.target) && closeMenu());
document.addEventListener('keydown', (e) => e.key === 'Escape' && (closeMenu(), $('settingsDrawer').classList.remove('open'), $('supportSheet').classList.remove('open')));

$('newChat').onclick = newSession;
$('browserBtn').onclick = () => send('chatToggle');
$('folderChip').onclick = () => send('folder');
$('revert').onclick = () => send('revert');
$('toggleSettings').onclick = () => ($('supportSheet').classList.remove('open'), $('settingsDrawer').classList.toggle('open'));
$('settingsClose').onclick = () => $('settingsDrawer').classList.remove('open');
$('all').onclick = () => send('all');
$('reject').onclick = () => send('discard');
for (const k of ['copy', 'watch', 'openSettings', 'test', 'hideBrowser', 'closeBrowser']) $(k).onclick = () => send(k);
$('openBrowser2').onclick = () => send('open');
$('parse').onclick = () => send('parse', $('paste').value);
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
const sup = (window.ConduitSupport && window.ConduitSupport.config) || {};
$('supportPill').onclick = () => (renderSupport(0), $('settingsDrawer').classList.remove('open'), $('supportSheet').classList.add('open'));
$('supportClose').onclick = () => $('supportSheet').classList.remove('open');
for (const b of document.querySelectorAll('#ppAmounts button'))
  b.onclick = () => {
    document.querySelectorAll('#ppAmounts button').forEach((x) => x.classList.toggle('on', x === b));
    renderSupport(+b.dataset.a);
  };
$('gumroadBtn').onclick = () => send('openUrl', sup.gumroadUrl);
$('kofiBtn').onclick = () => send('openUrl', sup.kofiUrl);
$('contactBtn').onclick = () => send('openUrl', sup.contactUrl);
for (const b of document.querySelectorAll('.suggest button'))
  b.onclick = () => {
    ta.value = b.dataset.q;
    autosize();
    sync();
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  };
autosize();
send('ready');
ta.focus();
