// AI chat inside VS Code's own integrated browser (VS Code 1.112+). Same interface as cdp.Browser.
// The tab is opened through an `editor-browser` debug session; js-debug's CDP proxy exposes the page.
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

class VsBrowser extends Browser {
  // o: { url(), name(), onChange() }
  constructor(o) {
    super(0);
    this.o = o;
    this.dbg = null; // root debug session that owns the browser tab
    this.proxy = ''; // js-debug CDP proxy ws url
    this.subs = [
      vscode.debug.onDidTerminateDebugSession((s) => {
        if (this.dbg && (s.id === this.dbg.id || (s.parentSession && s.parentSession.id === this.dbg.id))) this.reset();
      }),
    ];
  }

  static supported() {
    return verOk();
  }

  get visible() {
    return !!this.dbg;
  }

  reset() {
    this.cancel();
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
    await this.startDebug(url);
  }

  async startDebug(url) {
    if (!verOk()) throw new Error(`VS Code ${vscode.version} has no integrated browser. Update to 1.112+ or set conduit.browserView to "window".`);
    let root;
    const disposables = [];
    const pageSession = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for the integrated browser page.')), 30000);
      const done = () => {
        clearTimeout(timer);
        disposables.forEach((d) => d.dispose());
      };
      disposables.push(
        vscode.debug.onDidStartDebugSession((s) => {
          if (!s.parentSession && s.name === NAME) root = s;
          if (s.type === 'pwa-editor-browser' && s.parentSession && s.parentSession.name === NAME) done(), resolve(s);
        }),
        vscode.debug.onDidTerminateDebugSession((s) => {
          if (!s.parentSession && s.name === NAME) done(), reject(new Error('The integrated browser closed.'));
        })
      );
    });
    pageSession.catch(() => {});
    try {
      const ok = await vscode.debug.startDebugging(
        undefined,
        { type: 'editor-browser', request: 'launch', name: NAME, url, internalConsoleOptions: 'neverOpen' },
        { noDebug: true, suppressDebugToolbar: true, suppressDebugView: true, suppressDebugStatusbar: true, suppressSaveBeforeStart: true }
      );
      if (!ok) throw new Error('Could not open the integrated browser (editor-browser).');
      const page = await pageSession;
      const p = await vscode.commands.executeCommand('extension.js-debug.requestCDPProxy', page.id);
      if (!p) throw new Error('js-debug did not return a CDP proxy for the browser tab.');
      this.dbg = root || page.parentSession;
      this.proxy = `ws://${p.host}:${p.port}${p.path || ''}`;
      this.o.onChange && this.o.onChange();
    } catch (e) {
      if (root) void vscode.debug.stopDebugging(root);
      throw e;
    } finally {
      disposables.forEach((d) => d.dispose());
    }
  }

  // Find the AI Chat editor tab (integrated-browser editors have no public input type).
  findTab() {
    const known = ['TabInputText', 'TabInputTextDiff', 'TabInputCustom', 'TabInputWebview', 'TabInputNotebook', 'TabInputNotebookDiff', 'TabInputTerminal']
      .map((k) => vscode[k])
      .filter(Boolean);
    const all = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => !known.some((K) => t.input instanceof K));
    const title = this.title || '';
    return all.find((t) => title && t.label === title) || all.find((t) => t.label === this.o.name()) || all.find((t) => t.label === NAME) || (all.length === 1 ? all[0] : undefined);
  }

  async activate(t) {
    const g = vscode.window.tabGroups.all.indexOf(t.group);
    const N = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'][g];
    if (N) await vscode.commands.executeCommand(`workbench.action.focus${N}EditorGroup`);
    const i = t.group.tabs.indexOf(t);
    if (i >= 0 && i < 9) await vscode.commands.executeCommand(`workbench.action.openEditorAtIndex${i + 1}`);
    else if (i === t.group.tabs.length - 1) await vscode.commands.executeCommand(`workbench.action.lastEditorInGroup`);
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
    const d = this.dbg;
    this.reset();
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
    if (!this.proxy) throw new Error('AI Chat tab is not open.');
    const pg = new Page(this.proxy);
    await pg.connect();
    await pg.call('JsDebug.subscribe', { events: ['Page.*'] }).catch(() => {});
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
