// AI Chat tab: shows the controlled browser's AI page inside VS Code.
// Works with every site (no iframe): CDP screencast frames out, mouse/keyboard/text in.
const vscode = require('vscode');
const { Page } = require('./cdp');

const MOUSE = new Set(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']);
const KEY = new Set(['keyDown', 'rawKeyDown', 'keyUp']);
const okUrl = (u) => {
  u = String(u || '').trim();
  if (!u) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = (/^(localhost|127\.|\[::1\])/i.test(u) ? 'http://' : 'https://') + u;
  return /^https?:\/\//i.test(u) ? u : '';
};

class ChatPanel {
  // o: { browser, hostRe(), launch(), popOut(), extUri, onChange() }
  constructor(o) {
    this.o = o;
    this.panel = null;
    this.page = null;
    this.tid = '';
    this.casting = false;
    this.size = { w: 1000, h: 750, dpr: 1 };
    this.known = null;
    this.timer = null;
    this.tabsKey = '';
  }

  get visible() {
    return !!this.panel;
  }

  toggle() {
    this.panel ? this.hide() : this.show();
  }

  show(focus = true) {
    if (this.panel) return this.panel.reveal(undefined, !focus);
    const p = vscode.window.createWebviewPanel(
      'conduit.chat',
      'AI Chat',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: !focus },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    p.iconPath = vscode.Uri.joinPath(this.o.extUri, 'media', 'icon.svg');
    this.panel = p;
    p.webview.html = html(Math.random().toString(36).slice(2));
    p.onDidDispose(() => {
      this.panel = null;
      clearInterval(this.timer);
      this.detach();
      this.o.onChange && this.o.onChange();
    });
    p.onDidChangeViewState(() => (p.visible ? this.cast() : this.stopCast()));
    p.webview.onDidReceiveMessage((m) => this.onMsg(m));
    this.o.onChange && this.o.onChange();
  }

  hide() {
    if (this.panel) this.panel.dispose();
  }

  dispose() {
    this.hide();
  }

  post(m) {
    if (this.panel) this.panel.webview.postMessage(m);
  }

  status(v) {
    this.post({ t: 'status', v });
  }

  c(method, params) {
    return this.page && this.page.open ? this.page.call(method, params).catch(() => {}) : Promise.resolve();
  }

  async start() {
    try {
      this.status('Starting browser…');
      await this.o.launch();
      await this.poll();
      clearInterval(this.timer);
      this.timer = setInterval(() => this.poll(), 2000);
    } catch (e) {
      this.status(e.message);
    }
  }

  // Keep the tab list fresh; follow new tabs (sign-in popups, site switches) and closed ones.
  async poll() {
    if (!this.panel) return;
    const tabs = await this.o.browser.tabs();
    if (!tabs.length) {
      this.tid = '';
      return this.status((await this.o.browser.alive()) ? 'No tab open. Type a URL above.' : 'Browser closed. Press ⟳ to start it.');
    }
    const ids = new Set(tabs.map((t) => t.id));
    const fresh = this.known ? tabs.filter((t) => !this.known.has(t.id)) : [];
    this.known = ids;
    let want = null;
    if (fresh.length) want = fresh[fresh.length - 1];
    else if (!this.tid || !ids.has(this.tid) || !this.page || !this.page.open) want = tabs.find((t) => this.o.hostRe().test(t.url)) || tabs[0];
    if (want) await this.attach(want).catch((e) => this.status(e.message));
    const key = JSON.stringify(tabs.map((t) => [t.id, t.title, t.url])) + this.tid;
    if (key !== this.tabsKey) {
      this.tabsKey = key;
      this.post({ t: 'tabs', v: tabs.map((t) => ({ id: t.id, title: t.title || t.url })), cur: this.tid });
    }
  }

  async attach(t) {
    if (this.tid === t.id && this.page && this.page.open) return;
    this.detach();
    const pg = new Page(t.webSocketDebuggerUrl);
    await pg.connect();
    this.page = pg;
    this.tid = t.id;
    pg.onEvent = (m, p) => this.onEvent(m, p);
    pg.onClose = () => {
      if (this.page === pg) (this.page = null), (this.casting = false);
    };
    await this.c('Page.enable');
    await this.c('Page.bringToFront'); // background tabs do not paint
    await this.c('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.c('Page.setInterceptFileChooserDialog', { enabled: true });
    this.post({ t: 'url', v: t.url });
    this.status('');
    await this.resize();
  }

  detach() {
    this.stopCast();
    if (this.page) this.page.close();
    this.page = null;
    this.tid = '';
  }

  async resize() {
    const { w, h, dpr } = this.size;
    await this.c('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: false });
    if (this.casting) await this.stopCast();
    await this.cast();
  }

  async cast() {
    if (!this.page || this.casting || !this.panel || !this.panel.visible) return;
    this.casting = true;
    const { w, h, dpr } = this.size;
    await this.c('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: Math.round(w * dpr), maxHeight: Math.round(h * dpr), everyNthFrame: 1 });
  }

  async stopCast() {
    if (!this.casting) return;
    this.casting = false;
    await this.c('Page.stopScreencast');
  }

  async onEvent(m, p) {
    switch (m) {
      case 'Page.screencastFrame':
        this.c('Page.screencastFrameAck', { sessionId: p.sessionId });
        return this.post({ t: 'frame', d: p.data, m: p.metadata });
      case 'Page.frameNavigated':
        if (!p.frame.parentId) this.post({ t: 'url', v: p.frame.url });
        return;
      case 'Page.javascriptDialogOpening': {
        let accept = true;
        let promptText;
        if (p.type === 'alert') await vscode.window.showInformationMessage(p.message, { modal: true });
        else if (p.type === 'prompt') {
          promptText = await vscode.window.showInputBox({ prompt: p.message, value: p.defaultPrompt || '' });
          accept = promptText !== undefined;
        } else accept = (await vscode.window.showWarningMessage(p.message || 'Leave this page?', { modal: true }, 'OK')) === 'OK';
        return this.c('Page.handleJavaScriptDialog', { accept, promptText });
      }
      case 'Page.fileChooserOpened': {
        const u = await vscode.window.showOpenDialog({ canSelectMany: p.mode === 'selectMultiple', openLabel: 'Attach' });
        if (u && u.length && p.backendNodeId) await this.c('DOM.setFileInputFiles', { files: u.map((x) => x.fsPath), backendNodeId: p.backendNodeId });
        return;
      }
    }
  }

  async onMsg(m) {
    const v = m.v;
    switch (m.t) {
      case 'ready':
        return this.start();
      case 'size': {
        const w = Math.max(200, Math.min(4000, v.w | 0));
        const h = Math.max(150, Math.min(4000, v.h | 0));
        const dpr = Math.max(1, Math.min(3, +v.dpr || 1));
        this.size = { w, h, dpr };
        return this.resize();
      }
      case 'mouse':
        if (!MOUSE.has(v.type)) return;
        return this.c('Input.dispatchMouseEvent', {
          type: v.type,
          x: +v.x || 0,
          y: +v.y || 0,
          button: ['left', 'middle', 'right', 'none'].includes(v.button) ? v.button : 'none',
          buttons: v.buttons | 0,
          clickCount: v.clickCount | 0,
          modifiers: v.modifiers | 0,
          deltaX: +v.deltaX || 0,
          deltaY: +v.deltaY || 0,
        });
      case 'key':
        if (!KEY.has(v.type)) return;
        return this.c('Input.dispatchKeyEvent', {
          type: v.type,
          key: String(v.key || ''),
          code: String(v.code || ''),
          windowsVirtualKeyCode: v.vk | 0,
          nativeVirtualKeyCode: v.vk | 0,
          modifiers: v.modifiers | 0,
          text: v.text ? String(v.text) : undefined,
          unmodifiedText: v.text ? String(v.text) : undefined,
          commands: Array.isArray(v.commands) ? v.commands.map(String) : undefined,
        });
      case 'text':
        return v && this.c('Input.insertText', { text: String(v) });
      case 'nav': {
        const u = okUrl(v);
        if (!u) return;
        if (!this.page) return this.o.browser.newTab(u).then(() => this.poll(), () => {});
        return this.c('Page.navigate', { url: u });
      }
      case 'back':
      case 'fwd': {
        const h = await this.c('Page.getNavigationHistory');
        const e = h && h.entries[h.currentIndex + (m.t === 'back' ? -1 : 1)];
        return e && this.c('Page.navigateToHistoryEntry', { entryId: e.id });
      }
      case 'reload':
        if (!this.page) return this.start();
        return this.c('Page.reload');
      case 'tab': {
        const t = (await this.o.browser.tabs()).find((x) => x.id === v);
        return t && this.attach(t).catch((e) => this.status(e.message));
      }
      case 'pop':
        return this.o.popOut();
      case 'hide':
        return this.hide();
    }
  }
}

function html(n) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${n}'">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:12px var(--vscode-font-family)}
body{display:flex;flex-direction:column}
.bar{display:flex;gap:2px;align-items:center;padding:4px 6px;border-bottom:1px solid var(--vscode-panel-border,#333);flex:none}
.bar button{background:none;border:0;color:inherit;cursor:pointer;padding:3px 7px;border-radius:4px;font-size:13px;line-height:1.2}
.bar button:hover{background:var(--vscode-toolbar-hoverBackground,#ffffff1a)}
#url{flex:1;min-width:60px;margin:0 4px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);border-radius:4px;padding:3px 8px;font:inherit}
#url:focus{outline:1px solid var(--vscode-focusBorder)}
#tabs{max-width:170px;background:var(--vscode-dropdown-background);color:var(--vscode-dropdown-foreground);border:1px solid var(--vscode-dropdown-border,transparent);border-radius:4px;padding:2px;font:inherit}
#screen{flex:1;position:relative;overflow:hidden;background:#fff}
#scr{position:absolute;left:0;top:0;user-select:none;-webkit-user-drag:none;display:none}
#msg{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:20px;background:var(--vscode-editor-background);opacity:.85}
#kb{position:absolute;left:0;top:0;width:2px;height:2px;padding:0;border:0;opacity:0;resize:none;overflow:hidden}
</style></head><body>
<div class="bar">
  <button id="back" title="Back">&#8592;</button><button id="fwd" title="Forward">&#8594;</button><button id="reload" title="Reload">&#10227;</button>
  <input id="url" spellcheck="false" placeholder="URL">
  <select id="tabs" title="Browser tabs"></select>
  <button id="pop" title="Open as a separate window (passkeys, native pickers)">&#10697;</button>
  <button id="hide" title="Hide (browser keeps running) — Ctrl+Alt+C">&#10005;</button>
</div>
<div id="screen"><img id="scr" draggable="false" alt=""><div id="msg">Starting…</div><textarea id="kb" autocomplete="off" autocorrect="off" spellcheck="false"></textarea></div>
<script nonce="${n}">
const vs = acquireVsCodeApi();
const $ = (i) => document.getElementById(i);
const send = (t, v) => vs.postMessage({ t, v });
const scr = $('scr'), screen = $('screen'), kb = $('kb'), msg = $('msg'), url = $('url');
let meta = { deviceWidth: 1, deviceHeight: 1 };
let tabsKey = '';

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.t === 'frame') {
    meta = m.m;
    scr.src = 'data:image/jpeg;base64,' + m.d;
    scr.style.width = meta.deviceWidth + 'px';
    scr.style.height = meta.deviceHeight + 'px';
    scr.style.display = 'block';
    msg.style.display = 'none';
  } else if (m.t === 'status') {
    msg.textContent = m.v;
    msg.style.display = m.v ? 'flex' : 'none';
  } else if (m.t === 'url') {
    if (document.activeElement !== url) url.value = m.v;
  } else if (m.t === 'tabs') {
    const k = JSON.stringify(m);
    if (k === tabsKey) return;
    tabsKey = k;
    const s = $('tabs');
    s.textContent = '';
    for (const t of m.v) {
      const o = document.createElement('option');
      o.value = t.id;
      o.textContent = String(t.title).slice(0, 60);
      o.selected = t.id === m.cur;
      s.appendChild(o);
    }
  }
});

let rt;
new ResizeObserver(() => {
  clearTimeout(rt);
  rt = setTimeout(() => send('size', { w: screen.clientWidth, h: screen.clientHeight, dpr: window.devicePixelRatio || 1 }), 120);
}).observe(screen);

// ---- mouse ----
const pt = (e) => {
  const r = scr.getBoundingClientRect();
  return { x: (e.clientX - r.left) * meta.deviceWidth / (r.width || 1), y: (e.clientY - r.top) * meta.deviceHeight / (r.height || 1) };
};
const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BTN = ['left', 'middle', 'right'];
let down = -1, mv = null, raf = 0;
screen.addEventListener('mousedown', (e) => {
  e.preventDefault();
  down = e.button;
  const p = pt(e);
  kb.style.left = Math.max(0, e.clientX - screen.getBoundingClientRect().left) + 'px';
  kb.style.top = Math.max(0, e.clientY - screen.getBoundingClientRect().top) + 'px';
  kb.focus({ preventScroll: true });
  send('mouse', { type: 'mousePressed', ...p, button: BTN[e.button] || 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: mods(e) });
});
window.addEventListener('mouseup', (e) => {
  if (down < 0) return;
  down = -1;
  send('mouse', { type: 'mouseReleased', ...pt(e), button: BTN[e.button] || 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: mods(e) });
});
window.addEventListener('mousemove', (e) => {
  if (down < 0 && !screen.contains(e.target)) return;
  mv = e;
  if (!raf) raf = requestAnimationFrame(() => {
    raf = 0;
    send('mouse', { type: 'mouseMoved', ...pt(mv), button: down >= 0 ? BTN[down] : 'none', buttons: mv.buttons, modifiers: mods(mv) });
  });
});
screen.addEventListener('wheel', (e) => {
  e.preventDefault();
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
  send('mouse', { type: 'mouseWheel', ...pt(e), deltaX: e.deltaX * k, deltaY: e.deltaY * k, modifiers: mods(e) });
}, { passive: false });
screen.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- keyboard (text goes through insertText, so Thai / IME / emoji all work) ----
const VK = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45 };
const CMD = { a: 'selectAll', c: 'copy', x: 'cut', z: 'undo', y: 'redo' };
let comp = false;
kb.addEventListener('keydown', (e) => {
  if (e.isComposing || comp || e.keyCode === 229) return;
  const ctl = e.ctrlKey || e.metaKey;
  const vk = VK[e.key];
  const lk = e.key.toLowerCase();
  if (!vk && !(ctl && e.key.length === 1)) return;
  if (ctl && lk === 'v') return; // paste event below
  e.preventDefault();
  e.stopPropagation();
  const enter = e.key === 'Enter';
  const cmd = ctl && CMD[lk] ? (lk === 'z' && e.shiftKey ? 'redo' : CMD[lk]) : '';
  const k = { key: e.key, code: e.code, vk: vk || e.keyCode, modifiers: mods(e) };
  send('key', { ...k, type: enter ? 'keyDown' : 'rawKeyDown', text: enter ? '\\r' : '', commands: cmd ? [cmd] : undefined });
  send('key', { ...k, type: 'keyUp' });
});
const flush = () => {
  const v = kb.value;
  kb.value = '';
  if (v) send('text', v);
};
kb.addEventListener('compositionstart', () => (comp = true));
kb.addEventListener('compositionend', () => ((comp = false), flush()));
kb.addEventListener('input', () => !comp && flush());
kb.addEventListener('paste', (e) => {
  e.preventDefault();
  const v = e.clipboardData && e.clipboardData.getData('text');
  if (v) send('text', v);
});

// ---- toolbar ----
url.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  send('nav', url.value);
  kb.focus();
});
$('tabs').onchange = (e) => send('tab', e.target.value);
for (const k of ['back', 'fwd', 'reload', 'pop', 'hide']) $(k).onclick = () => send(k);
send('ready');
</script></body></html>`;
}

module.exports = { ChatPanel };
