// Injected into the AI chat tab (extension: chrome.scripting, VS Code: CDP). Finds the chat box, submits, waits for the reply.
(() => {
  const V = 4;
  if (window.__aidiff && window.__aidiff.v === V) return;
  // An older copy can stay in a long-lived tab after an update: stop its wait loop and replace it.
  if (window.__aidiff) window.__aidiff.aborted = true;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Per-site hints come from sites.js (injected first). Generic detection is the fallback; user selectors always win.
  const site = (window.ConduitSites && window.ConduitSites.siteFor(location.href)) || { input: '', send: '', stop: '' };

  function* kids(n) {
    if (n.nodeType === 1) {
      if (n.shadowRoot) {
        yield* n.shadowRoot.childNodes;
        return;
      }
      if (n.tagName === 'SLOT') {
        const a = n.assignedNodes({ flatten: true });
        if (a.length) {
          yield* a;
          return;
        }
      }
    }
    yield* n.childNodes;
  }

  const vis = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 20 && r.height > 8 && getComputedStyle(e).visibility !== 'hidden';
  };

  function deepAll(sel) {
    const out = [];
    (function w(n) {
      n.querySelectorAll(sel).forEach((e) => out.push(e));
      n.querySelectorAll('*').forEach((e) => {
        if (e.shadowRoot) w(e.shadowRoot);
      });
    })(document);
    return out;
  }

  function rawText() {
    const out = [];
    (function w(n) {
      for (const c of kids(n)) {
        if (c.nodeType === 3) out.push(c.nodeValue);
        else if (c.nodeType === 1) {
          const t = c.tagName;
          if (t === 'SCRIPT' || t === 'STYLE') continue;
          w(c);
        }
      }
    })(document.body);
    return out.join('');
  }

  const BLOCK = new Set(['block', 'flex', 'grid', 'list-item', 'table', 'table-row', 'flow-root']);
  function fmtText() {
    let out = '';
    (function w(n, pre) {
      for (const c of kids(n)) {
        if (c.nodeType === 3) out += pre ? c.nodeValue : c.nodeValue.replace(/\s+/g, ' ');
        else if (c.nodeType === 1) {
          const t = c.tagName;
          if (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT') continue;
          if (t === 'BR') {
            out += '\n';
            continue;
          }
          const cs = getComputedStyle(c);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const b = BLOCK.has(cs.display) || t === 'PRE';
          if (b && !out.endsWith('\n')) out += '\n';
          w(c, cs.whiteSpace.startsWith('pre'));
          if (b && !out.endsWith('\n')) out += '\n';
        }
      }
    })(document.body, false);
    return out;
  }

  const norm = (s) => (s || '').replace(/\s+/g, '');
  const lastMatch = (re, t) => {
    let m,
      l = null;
    re.lastIndex = 0;
    while ((m = re.exec(t))) l = m;
    return l;
  };
  // code rendered as <div> per line + "\n" text nodes => every 2nd line blank. Collapse it.
  function fixDouble(s) {
    const L = s.split('\n');
    if (L.length < 7) return s;
    let odd = 0,
      n = 0;
    for (let i = 1; i < L.length - 1; i += 2) {
      n++;
      if (!L[i].trim()) odd++;
    }
    return n && odd / n > 0.7 ? L.filter((_, i) => i % 2 === 0).join('\n') : s;
  }

  let inp = null;
  const val = () => (inp ? ('value' in inp ? inp.value : inp.textContent) : '');

  function findInput(o) {
    for (const sel of [o.inputSel, site.input]) {
      if (!sel) continue;
      const e = deepAll(sel).filter(vis).pop();
      if (e) return e;
    }
    const c = deepAll(
      'textarea,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"],input[type="text"]'
    ).filter((e) => vis(e) && !e.disabled && !e.readOnly);
    c.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return c[0];
  }

  function pressEnter() {
    const o = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    inp.dispatchEvent(new KeyboardEvent('keydown', o));
    inp.dispatchEvent(new KeyboardEvent('keypress', o));
    inp.dispatchEvent(new KeyboardEvent('keyup', o));
  }

  const A = (window.__aidiff = {
    v: V,
    // Untrusted typing (used by the Edge extension; the VS Code version uses CDP Input.insertText instead).
    async insert(text) {
      if (!inp) return false;
      inp.focus();
      if ('value' in inp) {
        const proto = inp.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(inp, text);
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        document.execCommand('selectAll');
        if (!document.execCommand('insertText', false, text) || !A.check(text)) {
          document.execCommand('selectAll');
          const dt = new DataTransfer();
          dt.setData('text/plain', text);
          inp.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }
      }
      await sleep(400);
      return A.check(text);
    },
    async sendAll(job, o) {
      o = o || {};
      A.aborted = false;
      const r = A.prepare(o);
      if (!r.ok) return { ok: false, err: r.err };
      if (!(await A.insert(job.text))) return { ok: false, err: 'could not type into the chat box' };
      if ((await A.submit(o)) === 'none') pressEnter();
      if (!(await A.sent(5000))) {
        pressEnter();
        if (!(await A.sent(3000))) {
          if ((await A.submit(o)) === 'none') pressEnter();
          if (!(await A.sent(3000))) return { ok: false, err: 'message stayed in the chat box (send button not found). Set a Send button selector in Settings.' };
        }
      }
      return A.wait(String(job.id), job.timeoutMs, o.quietMs || 1800, o.fallbackMs || 30000);
    },
    // true once the input has been cleared (message submitted) or the site shows it is generating
    async sent(ms) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        await sleep(250);
        if (A.inputLen() <= 20 || A.busy()) return true;
      }
      return false;
    },
    busy() {
      const sel = site.stop || 'button[aria-label^="Stop" i],button[aria-label*="stop generating" i],button[aria-label*="stop response" i],button[data-testid="stop-button"]';
      try {
        return deepAll(sel).some(vis);
      } catch {
        return false;
      }
    },
    prepare(o) {
      A.aborted = false;
      inp = findInput(o || {});
      if (!inp) return { ok: false, err: 'chat input not found. Open a chat page, or set the Chat box selector in Settings.' };
      inp.focus();
      if ('value' in inp) inp.select();
      else document.execCommand('selectAll');
      return { ok: true };
    },
    check(text) {
      return norm(val()).includes(norm(text).slice(-40));
    },
    inputLen() {
      return norm(val()).length;
    },
    // returns 'click' if a send button was clicked, 'none' if the caller should press Enter.
    // Waits up to ~3s for the button to become enabled (React/Angular update state after input).
    async submit(o) {
      o = o || {};
      const LABEL = /send|submit|ส่ง|run|ask/i;
      const find = () => {
        let b = [];
        for (const sel of [o.sendSel, site.send]) {
          if (!sel) continue;
          b = deepAll(sel);
          if (b.length) break;
        }
        if (!b.length)
          b = deepAll('button,[role="button"]').filter(
            (x) =>
              LABEL.test((x.getAttribute('aria-label') || '') + ' ' + (x.title || '') + ' ' + (x.getAttribute('mattooltip') || '') + ' ' + (x.getAttribute('data-testid') || '')) ||
              (x.type === 'submit' && x.closest('form') && x.closest('form').contains(inp))
          );
        b = b.filter((x) => vis(x) && !/feedback|stop/i.test(x.getAttribute('aria-label') || ''));
        const ir = inp.getBoundingClientRect();
        const d = (x) => {
          const r = x.getBoundingClientRect();
          return Math.hypot(r.x - ir.right, r.y - ir.y);
        };
        return b.sort((x, y) => d(x) - d(y));
      };
      for (let i = 0; i < 12; i++) {
        const b = find();
        const ok = b.find((x) => !x.disabled && x.getAttribute('aria-disabled') !== 'true');
        if (ok) {
          ok.click();
          return 'click';
        }
        if (!b.length && i > 2) break;
        await sleep(250);
      }
      return 'none';
    },
    async wait(id, timeoutMs, quietMs, fallbackMs) {
      const bre = new RegExp('@@BEGIN\\s*' + id + '(?!\\d)', 'g');
      const ere = new RegExp('@@END\\s*' + id + '(?!\\d)', 'g');
      const t0 = Date.now();
      const run = (A.run = (A.run || 0) + 1); // a newer send ends this loop
      let last = -1,
        changed = Date.now();
      // Reply ended without @@END: return what follows @@BEGIN instead of failing.
      const finish = (why) => {
        const f = fmtText();
        const fb = lastMatch(bre, f);
        const fe = lastMatch(ere, f);
        if (fb && fe && fe.index > fb.index) return { ok: true, text: fixDouble(f.slice(fb.index + fb[0].length, fe.index)) };
        if (fb) return { ok: true, partial: true, text: fixDouble(f.slice(fb.index + fb[0].length)).replace(/^\s*\)\.?/, '').replace(/\s+$/, '') };
        return { ok: false, err: why, tail: rawText().slice(-600) };
      };
      for (;;) {
        await sleep(1000);
        if (A.aborted || A.run !== run) return { ok: false, err: 'cancelled' };
        const raw = rawText();
        if (raw.length !== last) {
          last = raw.length;
          changed = Date.now();
        }
        const quiet = Date.now() - changed;
        const busy = A.busy();
        const b = lastMatch(bre, raw);
        const e = lastMatch(ere, raw);
        if (b && e && e.index > b.index && quiet >= quietMs && (quiet >= 15000 || !busy)) {
          const f = fmtText();
          const fb = lastMatch(bre, f);
          const fe = lastMatch(ere, f);
          if (fb && fe && fe.index > fb.index) return { ok: true, text: fixDouble(f.slice(fb.index + fb[0].length, fe.index)) };
        }
        // Never cut a reply that is still streaming: limits only count once the site is idle and the text has stopped changing.
        const idle = !busy && quiet >= Math.max(quietMs, 10000);
        if (idle && timeoutMs > 0 && Date.now() - t0 > timeoutMs) return finish('timeout waiting for reply');
        if (!busy && quiet >= fallbackMs) return finish('no @@END marker in reply');
      }
    },
  });
})();
