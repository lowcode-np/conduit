// Pure logic (no vscode dependency) so it can be tested with plain node.

function parse(text) {
  text = text.replace(/\r\n/g, '\n');
  const re = /<<<<<<< SEARCH[ \t]*([^\n]*)\n([\s\S]*?)\n?=======[ \t]*\n([\s\S]*?)\n?>>>>>>> REPLACE/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    let p = m[1].trim().replace(/^[`*"'\s]+|[`*"'\s]+$/g, '');
    if (!p) {
      const prev = text
        .slice(0, m.index)
        .split('\n')
        .reverse()
        .find((l) => l.trim() && !/^```/.test(l.trim()));
      if (prev) p = prev.trim().replace(/[`*:"']/g, '');
    }
    out.push({ path: p.replace(/\\/g, '/').replace(/^\.\//, ''), search: m[2], replace: m[3] });
  }
  return out;
}

const ind = (s) => s.match(/^\s*/)[0];

function reindent(lines, fi, si) {
  if (fi === si) return lines;
  return lines.map((l) => {
    if (!l.trim()) return l;
    if (fi.startsWith(si)) return fi.slice(si.length) + l;
    const extra = si.slice(fi.length);
    if (si.startsWith(fi) && l.startsWith(extra)) return l.slice(extra.length);
    return l;
  });
}

// text: LF-normalised file content. Returns {ok,text} | {ok:false,err}
function applyBlock(text, b, exists) {
  if (!b.search.trim()) {
    if (!exists) return { ok: true, text: b.replace.replace(/\n*$/, '\n') };
    const base = text ? text.replace(/\n*$/, '\n') : '';
    return { ok: true, text: base + b.replace.replace(/\n*$/, '\n') };
  }
  if (!exists) return { ok: false, err: 'file not found' };
  const s = b.search;
  const idx = text.indexOf(s);
  if (idx >= 0) {
    if (text.indexOf(s, idx + 1) >= 0) return { ok: false, err: 'SEARCH matches multiple places; add more context lines' };
    let end = idx + s.length;
    if (b.replace === '' && text[end] === '\n') end++;
    return { ok: true, text: text.slice(0, idx) + b.replace + text.slice(end) };
  }
  const L = text.split('\n');
  const S = s.split('\n');
  const R = b.replace === '' ? [] : b.replace.split('\n');
  const hits = [];
  for (let i = 0; i + S.length <= L.length; i++) {
    let ok = true;
    for (let j = 0; j < S.length; j++) {
      if (L[i + j].trim() !== S[j].trim()) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1)
    return { ok: false, err: hits.length ? 'SEARCH matches multiple places; add more context lines' : 'SEARCH text not found in file' };
  const i = hits[0];
  L.splice(i, S.length, ...reindent(R, ind(L[i]), ind(S[0])));
  return { ok: true, text: L.join('\n') };
}

// Parse an agent reply body (text between @@BEGIN/@@END) into commands, edits, notes, answer.
function parseReply(body) {
  body = body.replace(/\r\n/g, '\n');
  const edits = parse(body);
  const rest = body.replace(/<<<<<<< SEARCH[\s\S]*?>>>>>>> REPLACE/g, '');
  const acts = [];
  const notes = [];
  let done = null;
  let answer = null;
  const lines = rest.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || /^```/.test(l) || /^@@(BEGIN|END)\b/.test(l)) continue;
    const a = l.match(/^@@ANSWER\b\s*(.*)$/i);
    if (a) {
      const tail = lines.slice(i + 1).filter((x) => !/^\s*@@(END|BEGIN)\b/.test(x));
      answer = [a[1], ...tail].join('\n').replace(/^\n+|\s+$/g, '') || '(empty answer)';
      break;
    }
    const m = l.match(/^@@(READ|LIST|GREP|RUN|DONE)\b\s*(.*)$/i);
    if (m) {
      if (m[1].toUpperCase() === 'DONE') done = m[2] || 'done';
      else acts.push({ c: m[1].toUpperCase(), a: m[2].trim() });
    } else if (l.startsWith('#')) notes.push(l.replace(/^#+\s*/, ''));
  }
  return { edits, acts, notes, done, answer };
}

// Top-level declarations per language, for a compact project map (best effort, no parser).
const SYM_RULES = [
  [/\.(m?[jt]sx?|cjs)$/i, /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)|^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm],
  [/\.py$/i, /^[ \t]*(?:async\s+)?(?:def|class)\s+(\w+)/gm],
  [/\.(cs|java|kt)$/i, /^[ \t]*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|async|override|virtual|readonly)\s+)*(?:class|interface|enum|record|struct)\s+(\w+)|^[ \t]*(?:(?:public|private|protected|internal|static|async|override|virtual|final|abstract)\s+)+[\w<>\[\],.?]+[ \t]+(\w+)\s*\(/gm],
  [/\.go$/i, /^func\s+(?:\([^)]*\)\s*)?(\w+)|^type\s+(\w+)/gm],
  [/\.rs$/i, /^[ \t]*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+(\w+)/gm],
  [/\.php$/i, /^[ \t]*(?:(?:public|private|protected|static)\s+)*function\s+(\w+)|^[ \t]*(?:abstract\s+|final\s+)?class\s+(\w+)/gm],
  [/\.rb$/i, /^[ \t]*(?:def|class|module)\s+([\w:]+)/gm],
];
function symbolsFor(name, text) {
  const rule = SYM_RULES.find(([re]) => re.test(name));
  if (!rule) return [];
  const re = rule[1];
  re.lastIndex = 0;
  const out = [];
  let m;
  while ((m = re.exec(text)) && out.length < 30) {
    const v = (m[1] || m[2] || '').trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) module.exports = { parse, applyBlock, parseReply, symbolsFor };
else (typeof window !== 'undefined' ? window : globalThis).AiCore = { parse, applyBlock, parseReply, symbolsFor };
