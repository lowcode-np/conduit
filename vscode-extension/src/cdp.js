// Minimal Chrome DevTools Protocol client (works with Edge/Chrome launched with --remote-debugging-port).
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PAGE_SRC = fs.readFileSync(path.join(__dirname, 'sites.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'page.js'), 'utf8');

function getJson(port, p, timeout = 3000) {
  return new Promise((res, rej) => {
    const r = http.get({ host: '127.0.0.1', port, path: p, timeout }, (x) => {
      let b = '';
      x.on('data', (d) => (b += d));
      x.on('end', () => {
        try {
          res(JSON.parse(b));
        } catch (e) {
          rej(e);
        }
      });
    });
    r.on('error', rej);
    r.on('timeout', () => r.destroy(new Error('timeout')));
  });
}

class Page {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.open = false;
  }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.url, { perMessageDeflate: false });
      this.ws.on('open', () => ((this.open = true), res()));
      this.ws.on('error', rej);
      this.ws.on('close', () => {
        this.open = false;
        for (const [, p] of this.pending) p.rej(new Error('browser connection closed'));
        this.pending.clear();
      });
      this.ws.on('message', (m) => {
        const j = JSON.parse(m);
        const p = this.pending.get(j.id);
        if (!p) return;
        this.pending.delete(j.id);
        j.error ? p.rej(new Error(j.error.message)) : p.res(j.result);
      });
    });
  }
  call(method, params) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
    return r.result.value;
  }
  async enter() {
    const k = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await this.call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...k });
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

class Browser {
  constructor(port) {
    this.port = port;
    this.page = null;
    this.pageId = '';
  }

  async alive() {
    try {
      await getJson(this.port, '/json/version', 800);
      return true;
    } catch {
      return false;
    }
  }

  async target(hostRe) {
    try {
      const t = await getJson(this.port, '/json/list', 1500);
      return t.find((x) => x.type === 'page' && hostRe.test(x.url));
    } catch {
      return undefined;
    }
  }

  async attach(hostRe) {
    const t = await this.target(hostRe);
    if (!t) throw new Error('No AI chat tab found in the controlled browser. Open your AI site there and sign in.');
    if (!this.page || !this.page.open || this.pageId !== t.id) {
      if (this.page) this.page.close();
      this.page = new Page(t.webSocketDebuggerUrl);
      await this.page.connect();
      this.pageId = t.id;
    }
    if (!(await this.page.eval('!!(window.__aidiff && window.__aidiff.v === 3)'))) await this.page.eval(PAGE_SRC);
    return this.page;
  }

  cancel() {
    if (this.page) this.page.close();
    this.page = null;
  }

  // job: {id, text, timeoutMs}; o: {inputSel, sendSel, quietMs, fallbackMs}
  async send(job, hostRe, o) {
    const p = await this.attach(hostRe);
    let r = await p.eval(`__aidiff.prepare(${J(o)})`);
    if (!r.ok) throw new Error(r.err);
    await p.call('Input.insertText', { text: job.text });
    await sleep(400);
    if (!(await p.eval(`__aidiff.check(${J(job.text)})`))) throw new Error('Typing into the chat box failed (text not found in input).');
    const how = await p.eval(`__aidiff.submit(${J(o)})`);
    if (how === 'none') await p.enter();
    if (!(await p.eval('__aidiff.sent(5000)'))) {
      await p.enter();
      if (!(await p.eval('__aidiff.sent(3000)'))) {
        if ((await p.eval(`__aidiff.submit(${J(o)})`)) === 'none') await p.enter();
        if (!(await p.eval('__aidiff.sent(3000)'))) throw new Error('Message stayed in the chat box. Set conduit.sendSelector.');
      }
    }
    r = await p.eval(`__aidiff.wait(${J(String(job.id))},${job.timeoutMs},${o.quietMs || 1800},${o.fallbackMs || 30000})`);
    if (!r.ok) throw new Error(r.err + (r.tail ? '\n...' + r.tail : ''));
    return r.text;
  }
}

module.exports = { Browser, getJson };
