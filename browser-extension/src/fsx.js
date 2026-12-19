// Project folder access via File System Access API (FileSystemDirectoryHandle).
(function (root) {
  const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', '__pycache__', '.venv', 'venv', '.idea', '.next', 'target']);

  function globRe(g) {
    const body = g
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/?/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\u0000/g, '(?:.*/)?');
    return new RegExp('^' + body + '$', 'i');
  }

  class ProjectFS {
    constructor(h) {
      this.h = h;
    }
    split(p) {
      const a = String(p || '.').replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
      if (a.includes('..')) throw new Error('path outside project');
      return a;
    }
    async dir(parts, create) {
      let d = this.h;
      for (const p of parts) d = await d.getDirectoryHandle(p, { create: !!create });
      return d;
    }
    async file(p, create) {
      const a = this.split(p);
      const n = a.pop();
      if (!n) throw new Error('empty path');
      return (await this.dir(a, create)).getFileHandle(n, { create: !!create });
    }
    async exists(p) {
      try {
        await this.file(p, false);
        return true;
      } catch {
        return false;
      }
    }
    async read(p) {
      const f = await (await this.file(p, false)).getFile();
      if (f.size > 2e6) throw new Error('file too large');
      const t = await f.text();
      if (t.includes('\u0000')) throw new Error('binary file');
      return t;
    }
    async write(p, text) {
      const w = await (await this.file(p, true)).createWritable();
      await w.write(text);
      await w.close();
    }
    async remove(p) {
      const a = this.split(p);
      const n = a.pop();
      await (await this.dir(a, false)).removeEntry(n);
    }
    async list(p) {
      const d = await this.dir(this.split(p), false);
      const out = [];
      for await (const [n, h] of d.entries()) if (!SKIP.has(n)) out.push(n + (h.kind === 'directory' ? '/' : ''));
      return out.sort();
    }
    async walk(cb, dh = this.h, prefix = '', lim = { n: 3000 }) {
      for await (const [n, h] of dh.entries()) {
        if (SKIP.has(n) || lim.n <= 0) continue;
        if (h.kind === 'directory') await this.walk(cb, h, prefix + n + '/', lim);
        else {
          lim.n--;
          await cb(prefix + n, h);
        }
      }
    }
    async tree(depth = 3, max = 250) {
      const out = [];
      const go = async (d, dep, pre) => {
        const es = [];
        for await (const [n, h] of d.entries()) if (!SKIP.has(n) && !n.startsWith('.')) es.push([n, h]);
        es.sort((a, b) => (b[1].kind === 'directory') - (a[1].kind === 'directory') || a[0].localeCompare(b[0]));
        for (const [n, h] of es) {
          if (out.length > max) return;
          const isD = h.kind === 'directory';
          out.push(pre + n + (isD ? '/' : ''));
          if (isD && dep > 1) await go(h, dep - 1, pre + '  ');
        }
      };
      await go(this.h, depth, '');
      return out;
    }
    async grep(pat, glob) {
      let re;
      try {
        re = new RegExp(pat, 'i');
      } catch {
        re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }
      const gre = glob ? globRe(glob.includes('/') ? glob : '**/' + glob) : null;
      const hits = [];
      await this.walk(async (p, h) => {
        if (hits.length >= 80 || (gre && !gre.test(p))) return;
        const f = await h.getFile();
        if (f.size > 300000) return;
        const t = await f.text();
        if (t.includes('\u0000')) return;
        const L = t.split('\n');
        for (let i = 0; i < L.length && hits.length < 80; i++) if (re.test(L[i])) hits.push(`${p}:${i + 1}: ${L[i].trim().slice(0, 200)}`);
      });
      return hits;
    }
    async findByName(name) {
      const hits = [];
      await this.walk(async (p) => {
        if (p.split('/').pop() === name) hits.push(p);
      });
      return hits;
    }
  }
  root.ProjectFS = ProjectFS;
  if (typeof module !== 'undefined') module.exports = { ProjectFS };
})(typeof window !== 'undefined' ? window : globalThis);
