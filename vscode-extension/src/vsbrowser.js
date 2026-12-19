// AI chat inside VS Code's own integrated browser (VS Code 1.112+). Same interface as cdp.Browser.
// Transport 1: proposed `browser` API (window.openBrowserTab + startCDPSession) when VS Code grants it.
// Transport 2 (stable, default): an `editor-browser` debug session + js-debug's CDP proxy.
const vscode = require('vscode');
const { Browser, Page, PAGE_SRC } = require('./cdp');

const NAME = 'Conduit AI Chat';
// Tab label = page title, so pin the title to the provider name (survives SPA title changes).
const TITLE = (n) => `(function(n){if(window.__cdTitle)return window.__cdTitle(n);var name=n;var set=function(){if(document.title!==name)document.title=name};window.__cdTitle=function(x){name=x;set()};var go=function(){set();new MutationObserver(set).observe(document.head||document.documentElement,{subtree:true,childList:true,characterData:true})};document.readyState==='loading'?document.addEventListener('DOMContentLoaded',go):go()})(${JSON.stringify(n)})`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const verOk = () => {
  const [a, b] = vscode.version.split('.').map((x) => parseInt(x, 10));
  return a > 1 || (a === 1 && b >= 112);
};
const proposed = () => {
  try {
    return typeof vscode.window.openBrowserTab === 'function';
  } catch {
    return false; // declared but not enabled
  }
};

// CDP through a BrowserCDPSession: attach to the tab's page with a flat session.
class TabPage extends Page {
  constructor(tab) {
    super('');
    this.tab = tab;
  }
  async connect() {
    this.s = await this.tab.startCDPSession();
    this.open = true;
    this.s.onDidReceiveMessage((m) => this._msg(typeof m === 'string' ? JSON.parse(m) : m));
    this.s.onDidClose(() => this._closed());
    const { sessionId: b } = await this.call('Target.attachToBrowserTarget', {}, null);
    const { targetInfos } = await this.call('Target.getTargets', {}, b);
    const t = targetInfos.find((x) => x.type === 'page');
    if (!t) throw new Error('No page in the AI Chat tab.');
    this.sid = (await this.call('Target.attachToTarget', { targetId: t.targetId, flatten: true }, b)).sessionId;
  }
  _send(o) {
    Promise.resolve(this.s.sendMessage(o)).catch((e) => {
      const p = this.pending.get(o.id);
      if (p) this.pending.delete(o.id), p.rej(e);
    });
  }
  close() {
    try {
      this.s.close();
    } catch {}
  }
}

class VsBrowser extends Browser {
  // o: { url(), name(), onChange() }
  constructor(o) {
    super(0);
    this.o = o;
    this.tab = null; // BrowserTab (proposed API)
    this.dbg = null; // root debug session
    this.proxy = ''; // js-debug CDP proxy ws url
    this.subs = [
      vscode.debug.onDidTerminateDebugSession((s) => {
        if (this.dbg && (s.id === this.dbg.id || (s.parentSession && s.parentSession.id === this.dbg.id))) this.reset();
      }),
    ];
    if (proposed())
      try {
        this.subs.push(vscode.window.onDidCloseBrowserTab((t) => t === this.tab && this.reset()));
      } catch {}
  }

  static supported() {
    return verOk();
  }

  get visible() {
    return !!(this.tab || this.dbg);
  }

  reset() {
    this.cancel();
    this.tab = null;
    this.dbg = null;
    this.proxy = '';
    this.o.onChange && this.o.onChange();
  }

  async alive() {
    return this.visible;
  }

  async tabs() {
    return this.visible ? [{ id: 'conduit', url: '' }] : [];
  }

  // ---- show / hide ----
  async open(focus = true, url) {
    if (this.visible) return url ? this.navigate(url) : focus ? this.reveal() : undefined;
    url = url || this.o.url();
    if (proposed()) {
      try {
        this.tab = await vscode.window.openBrowserTab(url, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: !focus, background: !focus });
        this.o.onChange && this.o.onChange();
        return;
      } catch {
        this.tab = null; // proposal not granted: use the debug-session path
      }
    }
    await this.startDebug(url);
  }

  async startDebug(url) {
    if (!verOk()) throw new Error(`VS Code ${vscode.version} has no integrated browser. Update to 1.112+ or set conduit.browserView to "window".`);
    let root;
    let child;
    const sub = vscode.debug.onDidStartDebugSession((s) => {
      if (!root && s.name === NAME && !s.parentSession) root = s;
      else if (root && s.parentSession && s.parentSession.id === root.id) child = s;
    });
    try {
      const ok = await vscode.debug.startDebugging(
        undefined,
        { type: 'editor-browser', request: 'launch', name: NAME, url, internalConsoleOptions: 'neverOpen' },
        { noDebug: true, suppressDebugToolbar: true, suppressDebugView: true, suppressDebugStatusbar: true }
      );
      if (!ok) throw new Error('Could not open the integrated browser (editor-browser).');
      for (let i = 0; i < 50 && !child; i++) await sleep(200);
      root = root || vscode.debug.activeDebugSession;
      if (!root) throw new Error('Integrated browser session not found.');
      const p = await Promise.race([(child || root).customRequest('requestCDPProxy'), sleep(30000).then(() => Promise.reject(new Error('CDP proxy timed out')))]);
      this.dbg = root;
      this.proxy = `ws://${p.host}:${p.port}${p.path || ''}`;
      this.o.onChange && this.o.onChange();
    } finally {
      sub.dispose();
    }
  }

  // Find the AI Chat editor tab (integrated-browser editors have no public input type).
  findTab() {
    const known = ['TabInputText', 'TabInputTextDiff', 'TabInputCustom', 'TabInputWebview', 'TabInputNotebook', 'TabInputNotebookDiff', 'TabInputTerminal']
      .map((k) => vscode[k])
      .filter(Boolean);
    const all = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => !known.some((K) => t.input instanceof K));
    const title = (this.tab && this.tab.title) || this.title || '';
    return all.find((t) => title && t.label === title) || all.find((t) => t.label === this.o.name()) || all.find((t) => t.label === NAME) || (all.length === 1 ? all[0] : undefined);
  }

  async activate(t) {
    const g = vscode.window.tabGroups.all.indexOf(t.group);
    const N = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'][g];
    if (N) await vscode.commands.executeCommand(`workbench.action.focus${N}EditorGroup`);
    const i = t.group.tabs.indexOf(t);
    if (i >= 0 && i < 9) await vscode.commands.executeCommand(`workbench.action.openEditorAtIndex${i + 1}`);
    else if (i === t.group.tabs.length - 1) await vscode.commands.executeCommand('workbench.action.lastEditorInGroup');
  }

  get shown() {
    const t = this.visible && this.findTab();
    return !!(t && t.isActive);
  }

  // Bring the AI Chat tab to the front.
  async reveal() {
    await this.target(/./); // refresh title
    const t = this.findTab();
    if (t) await this.activate(t);
  }

  // Send the tab behind your code. The page keeps running, so the agent keeps working.
  async hide() {
    if (!this.visible) return;
    await this.target(/./);
    const t = this.findTab();
    if (!t || !t.isActive) return;
    await this.activate(t);
    if (t.group.tabs.length > 1) return vscode.commands.executeCommand('workbench.action.openPreviousRecentlyUsedEditorInGroup');
    if (vscode.window.tabGroups.all.length > 1) {
      await vscode.commands.executeCommand('workbench.action.moveEditorToFirstGroup');
      await vscode.commands.executeCommand('workbench.action.openPreviousRecentlyUsedEditorInGroup');
    }
  }

  // Really close it (stops the page).
  close() {
    const t = this.tab;
    const d = this.dbg;
    this.reset();
    if (t) t.close();
    if (d) vscode.debug.stopDebugging(d);
  }

  toggle() {
    if (!this.visible) return this.open(true);
    return this.shown ? this.hide() : this.reveal();
  }

  show(focus = true) {
    return this.visible ? this.reveal() : this.open(focus);
  }

  dispose() {
    this.cancel();
    this.subs.forEach((d) => d.dispose());
  }

  // ---- CDP ----
  async conn() {
    if (this.page && this.page.open) return this.page;
    let pg;
    if (this.tab) pg = new TabPage(this.tab);
    else if (this.proxy) pg = new Page(this.proxy);
    else throw new Error('AI Chat tab is not open.');
    await pg.connect();
    if (this.proxy) await pg.call('JsDebug.subscribe', { events: ['Page.*'] }).catch(() => {});
    this.page = pg;
    await this.pinTitle(pg);
    return pg;
  }

  async pinTitle(pg) {
    const n = this.o.name();
    if (pg.titleScript) await pg.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: pg.titleScript }).catch(() => {});
    await pg.call('Page.enable').catch(() => {});
    const r = await pg.call('Page.addScriptToEvaluateOnNewDocument', { source: TITLE(n) }).catch(() => null);
    pg.titleScript = r && r.identifier;
    await pg.eval(TITLE(n)).catch(() => {});
  }

  async target(hostRe) {
    if (!this.visible) return undefined;
    try {
      const p = await this.conn();
      const href = await p.eval('location.href');
      await p.eval(TITLE(this.o.name())).catch(() => {});
      this.title = this.o.name();
      return hostRe.test(href) ? { id: 'conduit', url: href } : undefined;
    } catch {
      return undefined;
    }
  }

  async attach(hostRe) {
    const p = await this.conn();
    if (!hostRe.test(await p.eval('location.href'))) throw new Error('Open your AI site in the AI Chat tab and sign in.');
    if (!(await p.eval('!!(window.__aidiff && window.__aidiff.v === 3)'))) await p.eval(PAGE_SRC);
    return p;
  }

  async navigate(url) {
    if (!this.visible) return this.open(true, url);
    const pg = await this.conn();
    await this.pinTitle(pg);
    await pg.call('Page.navigate', { url });
  }
}

module.exports = { VsBrowser };
