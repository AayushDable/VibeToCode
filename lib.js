'use strict';

// Pure helpers (no VS Code API) so they can be unit tested.

// Remove blank lines at the start and any whitespace at the end, but keep the
// indentation of the first real line (trimming it would skew relative indentation).
function stripBlankEdges(s) {
  return String(s).replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
}

// Remove <think>...</think> reasoning that some models put inline in the reply. An
// unterminated <think> means everything after it is still reasoning.
function stripThink(s) {
  return String(s)
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<think(?:ing)?>[\s\S]*$/i, '');
}

function clean(t) {
  t = stripBlankEdges(stripThink(t || ''));
  const m = t.match(/```[\w-]*\r?\n([\s\S]*?)```/);
  if (m) t = stripBlankEdges(m[1]);
  const unticked = t.replace(/^`+|`+$/g, '');
  if (unticked !== t) t = stripBlankEdges(unticked);
  // drop a leading language label like "python:"
  return t.replace(
    /^(python|py|javascript|js|typescript|ts|bash|shell|sql|java|cpp|rust|ruby|php)\s*:\s*/i,
    ''
  );
}

// Tailscale devices: addresses in 100.64.0.0/10 (the range Tailscale hands out) or a
// MagicDNS name under .ts.net. Traffic between tailnet devices is encrypted by Tailscale.
function isTailscaleHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h.length > '.ts.net'.length && h.endsWith('.ts.net')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return !!m && Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
}

// True only for loopback and private-network addresses (exact IPv4 literals or localhost).
// Tailscale devices count as well, but only when opts.allowTailscale is true.
function isPrivateHost(hostname, opts) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  if (opts && opts.allowTailscale === true && isTailscaleHost(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

// Decide whether a request may be sent. Returns { url } or { error }.
// opts.allowTailscale (default false) lets plain http through to Tailscale devices.
function checkEndpoint(base, apiKey, opts) {
  let u;
  try {
    u = new URL(base);
  } catch {
    return { error: 'vibetocode.apiBase is not a valid URL.' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: 'vibetocode.apiBase must start with https:// or http://.' };
  }
  if (u.username || u.password) {
    return { error: 'Do not put credentials in vibetocode.apiBase. Use "VibeToCode: Set API Key".' };
  }
  const local = isPrivateHost(u.hostname, opts);
  if (u.protocol === 'http:' && !local) {
    return {
      error:
        'Refusing plain http to a non-local host: your code and key would travel unencrypted. Use https.' +
        (isTailscaleHost(u.hostname)
          ? ' This looks like a Tailscale device: turn on "vibetocode.allowTailscale" to allow http to it.'
          : '')
    };
  }
  if (!apiKey && !local) {
    return { error: 'No API key set. Run "VibeToCode: Set API Key".' };
  }
  return { url: u.href.replace(/\/+$/, '') + '/chat/completions' };
}

// Pull the reply text out of an OpenAI-style response, or return null.
function extractText(j) {
  const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return typeof t === 'string' ? t : null;
}

// What one streamed (or complete) chunk contributes: { content, reasoning }.
// Reasoning shows up under different names depending on the provider:
//   reasoning (OpenRouter), reasoning_content (DeepSeek, vLLM, llama.cpp),
//   reasoning_details[].text (OpenRouter, only used if no plain string came with it).
function extractDelta(j) {
  const ch = j && j.choices && j.choices[0];
  const d = (ch && (ch.delta || ch.message)) || {};
  let reasoning = '';
  if (typeof d.reasoning === 'string') reasoning = d.reasoning;
  else if (typeof d.reasoning_content === 'string') reasoning = d.reasoning_content;
  else if (Array.isArray(d.reasoning_details)) {
    reasoning = d.reasoning_details
      .map((x) => (x && typeof x.text === 'string' ? x.text : ''))
      .join('');
  }
  return { content: typeof d.content === 'string' ? d.content : '', reasoning };
}

// Token usage as reported by the server, from whichever spelling it uses. Returns
// { prompt, completion, cached } (cached is null when the server doesn't say) or null.
//   OpenAI-style:  prompt_tokens / completion_tokens, prompt_tokens_details.cached_tokens
//   DeepSeek-style: prompt_cache_hit_tokens
//   Anthropic-style: input_tokens (excludes cache) + cache_read_input_tokens + cache_creation_input_tokens
function extractUsage(j) {
  const u = j && j.usage;
  if (!u || typeof u !== 'object') return null;
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
  let prompt = num(u.prompt_tokens);
  let cached = null;
  const d = u.prompt_tokens_details || u.input_tokens_details;
  if (d && num(d.cached_tokens) !== null) cached = num(d.cached_tokens);
  else if (num(u.prompt_cache_hit_tokens) !== null) cached = num(u.prompt_cache_hit_tokens);
  if (prompt === null && num(u.input_tokens) !== null) {
    prompt = u.input_tokens;
    if (num(u.cache_read_input_tokens) !== null) {
      cached = u.cache_read_input_tokens;
      prompt += cached + (num(u.cache_creation_input_tokens) || 0);
    }
  }
  if (prompt === null) return null;
  if (cached !== null && cached > prompt) cached = prompt;
  return { prompt, completion: num(u.completion_tokens) ?? num(u.output_tokens), cached };
}

// 12400 -> "12.4k"
function fmtTokens(n) {
  n = Math.max(0, Math.round(n));
  return n < 1000 ? String(n) : (n / 1000).toFixed(n < 100000 ? 1 : 0).replace(/\.0$/, '') + 'k';
}

// Incremental server-sent-events reader. feed() any chunk boundaries; onData gets each
// parsed JSON payload, onDone fires on [DONE].
function createSSEParser(onData, onDone) {
  let buf = '';
  const line = (l) => {
    if (!l.startsWith('data:')) return;
    const p = l.slice(5).trim();
    if (!p) return;
    if (p === '[DONE]') return onDone && onDone();
    let j;
    try {
      j = JSON.parse(p);
    } catch {
      return; // keep-alive or partial junk
    }
    onData(j);
  };
  return {
    feed(chunk) {
      buf += chunk;
      let i;
      while ((i = buf.search(/\r?\n/)) !== -1) {
        const l = buf.slice(0, i);
        buf = buf.slice(buf[i] === '\r' ? i + 2 : i + 1);
        line(l);
      }
    },
    end() {
      if (buf) line(buf.replace(/\r$/, ''));
      buf = '';
    }
  };
}

// Splits streamed content into { content, reasoning } when a model writes its thinking
// inline between <think> and </think>. Tags may be split across chunks.
function createThinkSplitter() {
  let inThink = false;
  let hold = '';
  const OPEN = /<think(?:ing)?>/i;
  const CLOSE = /<\/think(?:ing)?>/i;
  function push(text, final) {
    let s = hold + text;
    hold = '';
    let content = '';
    let reasoning = '';
    for (;;) {
      const m = (inThink ? CLOSE : OPEN).exec(s);
      if (m) {
        (inThink ? (reasoning += s.slice(0, m.index)) : (content += s.slice(0, m.index)));
        s = s.slice(m.index + m[0].length);
        inThink = !inThink;
        continue;
      }
      // keep a possible half-written tag for the next chunk
      let keep = 0;
      if (!final) {
        const lt = s.lastIndexOf('<');
        if (lt !== -1 && s.length - lt < 11 && !s.slice(lt).includes('>')) keep = s.length - lt;
      }
      hold = s.slice(s.length - keep);
      const out = s.slice(0, s.length - keep);
      if (inThink) reasoning += out;
      else content += out;
      return { content, reasoning };
    }
  }
  return { feed: (t) => push(t, false), flush: () => push('', true) };
}

// Request fields that ask for a reasoning level. OpenRouter wants reasoning:{effort};
// OpenAI-style servers (OpenAI, Groq, DeepSeek, vLLM, llama.cpp...) want reasoning_effort.
// An empty effort sends nothing, so the model uses its own default.
function reasoningParams(base, effort) {
  const e = String(effort || '').trim();
  if (!e) return {};
  let host = '';
  try {
    host = new URL(base).hostname.toLowerCase();
  } catch {}
  return host === 'openrouter.ai' || host.endsWith('.openrouter.ai')
    ? { reasoning: { effort: e } }
    : { reasoning_effort: e };
}

// ---- conversation memory ----

// Rough size of a message list. No tokenizer is bundled, so this is ~3.5 characters per
// token plus a little per-message overhead; good enough to decide when to trim.
function estimateTokens(msgs) {
  let n = 0;
  for (const m of msgs) n += Math.ceil(String(m.content || '').length / 3.5) + 4;
  return n;
}

// True if two code snippets are the same apart from indentation, tabs vs spaces, line
// endings, trailing whitespace and blank lines at the edges. Used to notice that the
// user re-selected exactly what the assistant wrote last.
function sameCode(a, b) {
  const norm = (t) =>
    stripBlankEdges(fitIndent(String(t), { base: '', tabSize: 4, insertSpaces: true }))
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''))
      .join('\n');
  const x = norm(a);
  return x !== '' && x === norm(b);
}

// The user message as sent in memory mode. First word says what kind of request it is
// (the system prompt explains the three kinds). With `unchanged`, the code is replaced
// by a pointer to the assistant's previous reply instead of being sent a second time.
function memoryUser(kind, lang, p, unchanged) {
  const l = lang ? ' (' + lang + ')' : '';
  if (kind === 'quick') return 'Command' + l + ': ' + p.text;
  if (kind === 'implement') return 'Implement' + l + ':\n' + p.code;
  return (
    'Rewrite' + l + ': ' + p.instr + '\n\nCode:' +
    (unchanged ? ' (unchanged from your previous reply)' : '\n' + p.code)
  );
}

// Middle-out trimming of a flat [user, assistant, user, assistant, ...] history.
// Keeps the first `keepHead` exchanges and the newest one, and removes exchanges from the
// middle outward, in whole pairs. Only acts when the total goes over `limit`, and then
// trims down to `limit * ratio` so the next several requests keep the exact same prefix
// (a prompt cache only helps while the start of the conversation stays identical).
// `fixedTokens` is what is always sent besides history (system, examples, new message).
function middleOut(history, o) {
  const limit = o.limit;
  const fixed = o.fixedTokens || 0;
  const keepHead = o.keepHead === undefined ? 1 : o.keepHead;
  const target = Math.floor(limit * (o.ratio || 0.7));
  const pairs = [];
  for (let i = 0; i + 1 < history.length; i += 2) pairs.push([history[i], history[i + 1]]);
  const size = (ps) => fixed + estimateTokens(ps.flat());
  if (size(pairs) <= limit) return history;

  while (size(pairs) > target && pairs.length > keepHead + 1) {
    const droppable = pairs.length - keepHead - 1;
    pairs.splice(keepHead + Math.floor(droppable / 2), 1);
  }
  // Still too big: the head goes too, oldest first. The newest exchange always stays.
  while (size(pairs) > target && pairs.length > 1) pairs.shift();
  return pairs.flat();
}

// Re-indent model output so it fits where it will be inserted.
//   base        indentation string of the block being replaced
//   firstInline true if the first line continues existing text on the line (no base for it)
//   tabSize / insertSpaces  the editor's indentation style
// The model's own leading indentation is removed first (common prefix), then relative
// indentation is kept and rebuilt on top of `base` in the editor's style.
function fitIndent(text, opts) {
  const o = opts || {};
  const base = o.base || '';
  const firstInline = !!o.firstInline;
  const tabSize = Number(o.tabSize) > 0 ? Number(o.tabSize) : 4;
  const insertSpaces = o.insertSpaces !== false;

  const lines = String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^[ \t]+/, (w) => w.replace(/\t/g, ' '.repeat(tabSize))));

  let min = Infinity;
  for (const l of lines) {
    if (l.trim() === '') continue;
    min = Math.min(min, l.match(/^ */)[0].length);
  }
  if (!Number.isFinite(min)) min = 0;

  return lines
    .map((l, i) => {
      if (l.trim() === '') return '';
      const body = l.slice(min);
      if (i === 0 && firstInline) return body.trimStart();
      const rel = body.match(/^ */)[0].length;
      const lead = insertSpaces
        ? ' '.repeat(rel)
        : '\t'.repeat(Math.floor(rel / tabSize)) + ' '.repeat(rel % tabSize);
      return base + lead + body.trimStart();
    })
    .join('\n');
}

// ---- long-code mode: line hunks (used only by the annotate pass) ----
//
// Long code is worked on in anchored parts (see below). Code that has no @part comments yet is
// first shown once as a numbered listing, and the model answers with "insert after line N"
// hunks that add the comments (and nothing else).

// "N| text" per line (an empty line is just "N|").
function numberLines(lines, from) {
  const f = from || 1;
  return lines.map((l, i) => f + i + '|' + (l === '' ? '' : ' ' + l)).join('\n');
}

// Number of lines of a selection, the way a snapshot would count it.
function countLines(text) {
  return stripBlankEdges(text).split(/\r?\n/).length;
}

const HUNK =
  /^@@[ \t]*(replace|insert|delete|view)\b(?:[ \t]*(?:after|lines?))?[ \t]*(\d+)?(?:[ \t]*(?:-|–|—|\.\.|:|to)[ \t]*(\d+))?[ \t]*(?:@@)?[ \t]*(?:\|[ \t]?(.*))?$/i;
const FENCE = /^[ \t]*```[\w+-]*[ \t]*$/;

function cleanBody(body) {
  let b = body.slice();
  while (b.length && b[b.length - 1].trim() === '') b.pop();
  const fences = b.filter((l) => FENCE.test(l)).length;
  if (b.length && FENCE.test(b[0]) && fences % 2 === 0) {
    b.shift();
    if (b.length && FENCE.test(b[b.length - 1])) b.pop();
  } else if (b.length && FENCE.test(b[b.length - 1]) && fences % 2 === 1) {
    b.pop(); // the closing fence of a reply that was wrapped as a whole
  }
  while (b.length && b[b.length - 1].trim() === '') b.pop();
  // models sometimes copy the "N| " prefix of the listing into the new lines
  const real = b.filter((l) => l.trim() !== '');
  if (real.length && real.every((l) => /^\d+\| ?/.test(l))) b = b.map((l) => l.replace(/^\d+\| ?/, ''));
  return b;
}

// Parse a reply in the hunk format. Anything before the first header is ignored.
//   @@ replace A-B | text of line A     new lines replace lines A..B
//   @@ insert N | text of line N        new lines go after line N (0 = top)
//   @@ delete A-B | text of line A
//   @@ view A-B   /   @@ view           ask to see lines / everything
// Returns { hunks: [{ type, a, b, anchor, body }] }.
function parsePatch(raw) {
  const hunks = [];
  let cur = null;
  for (const l of stripThink(String(raw)).replace(/\r\n/g, '\n').split('\n')) {
    const m = HUNK.exec(l);
    if (m) {
      cur = {
        type: m[1].toLowerCase(),
        a: m[2] === undefined ? null : Number(m[2]),
        b: m[3] === undefined ? null : Number(m[3]),
        anchor: m[4] === undefined ? '' : m[4].replace(/^\d+\| ?/, ''),
        body: []
      };
      hunks.push(cur);
    } else if (cur) {
      cur.body.push(l);
    }
  }
  for (const h of hunks) h.body = h.type === 'view' || h.type === 'delete' ? [] : cleanBody(h.body);
  return { hunks };
}

const normLine = (s) => String(s).trim().replace(/\s+/g, ' ');

// A model sometimes cuts a long anchor short and marks it with "...".
const normAnchor = (s) => normLine(s).replace(/\s*(?:\.\.\.|…)$/, '');

// Does the line at the stated position fit the anchor? The whole line must match, unless the
// model marked the anchor as cut off with "...". (A bare prefix would let "return x + 1" pass
// for "return x + 10", and a hunk silently landing on the wrong line is the worst outcome.)
function anchorMatches(line, anchor) {
  const a = normAnchor(anchor);
  if (!a) return true;
  const l = normLine(line);
  return l === a || (a !== normLine(anchor) && l.startsWith(a));
}

function excerptAround(lines, at, pad) {
  const n = lines.length;
  const from = Math.max(1, Math.min(n, at) - pad);
  const to = Math.min(n, Math.max(1, Math.min(n, at)) + pad);
  return 'Current lines ' + from + '-' + to + ':\n' + numberLines(lines.slice(from - 1, to), from);
}

// Check hunks against the snapshot's current lines. The anchor text on each header is
// compared with the line the hunk points at; when it does not match but occurs exactly
// once nearby, the numbers are shifted to it. Returns { ops } or { errors: [string] }.
function resolveHunks(lines, hunks) {
  const n = lines.length;
  const errors = [];
  const ops = [];
  hunks.forEach((h, k) => {
    const what =
      'hunk ' + (k + 1) + ' (' + h.type + ' ' + (h.a === null ? '?' : h.b === null || h.type === 'insert' ? h.a : h.a + '-' + h.b) + ')';
    if (h.a === null) return errors.push(what + ': no line number.');
    let a = h.a;
    let b = h.type === 'insert' ? h.a : h.b === null ? h.a : h.b;
    if (a > b) return errors.push(what + ': the range runs backwards.');
    if (h.anchor && a >= 1) {
      const here = a <= n && anchorMatches(lines[a - 1], h.anchor);
      if (!here) {
        const found = [];
        // Moving a hunk is riskier than checking one, so here the whole line must match.
        const want = normAnchor(h.anchor);
        if (want.length >= 6) {
          for (let i = Math.max(1, a - 25); i <= Math.min(n, a + 25); i++) if (normLine(lines[i - 1]) === want) found.push(i);
        }
        if (found.length === 1) {
          const d = found[0] - a;
          a += d;
          b += d;
        } else {
          return errors.push(
            what + ': line ' + a + ' is not "' + normLine(h.anchor) + '" (' +
              (a <= n ? 'it is "' + normLine(lines[a - 1]) + '"' : 'the snapshot has ' + n + ' lines') + ').\n' +
              excerptAround(lines, a, 6)
          );
        }
      }
    }
    if (h.type === 'insert' ? a < 0 || a > n : a < 1 || b > n) {
      return errors.push(what + ': outside the snapshot, which has ' + n + ' lines.\n' + excerptAround(lines, a, 6));
    }
    ops.push({ type: h.type, a, b, body: h.body });
  });
  if (errors.length) return { errors };

  const reps = ops.filter((o) => o.type !== 'insert').sort((x, y) => x.a - y.a);
  for (let i = 1; i < reps.length; i++) {
    if (reps[i].a <= reps[i - 1].b) errors.push('hunks overlap around line ' + reps[i].a + '.');
  }
  for (const ins of ops.filter((o) => o.type === 'insert')) {
    for (const r of reps) if (ins.a >= r.a && ins.a < r.b) errors.push('insert after line ' + ins.a + ' lies inside the range ' + r.a + '-' + r.b + ' that another hunk changes.');
  }
  return errors.length ? { errors } : { ops };
}

// Apply resolved hunks, all against the same (current) numbering. `origin` follows along:
// new lines get 0. Returns { lines, origin }.
function applyHunks(lines, origin, ops) {
  const L = lines.slice();
  const O = origin.slice();
  const idx = (o) => (o.type === 'insert' ? o.a : o.a - 1);
  const order = ops
    .map((o, i) => ({ o, i }))
    .sort((x, y) => {
      if (idx(x.o) !== idx(y.o)) return idx(y.o) - idx(x.o); // bottom first, so numbers stay valid
      const kx = x.o.type === 'insert' ? 1 : 0;
      const ky = y.o.type === 'insert' ? 1 : 0;
      if (kx !== ky) return kx - ky; // a replace starting here goes first, the insert then lands before it
      return y.i - x.i;
    });
  for (const { o } of order) {
    if (o.type === 'insert') {
      L.splice(o.a, 0, ...o.body);
      O.splice(o.a, 0, ...o.body.map(() => 0));
    } else {
      const body = o.type === 'delete' ? [] : o.body;
      L.splice(o.a - 1, o.b - o.a + 1, ...body);
      O.splice(o.a - 1, o.b - o.a + 1, ...body.map(() => 0));
    }
  }
  return { lines: L, origin: O };
}

// ---- long-code mode: anchored parts ----
//
// Long code is split into parts. A part starts with an anchor comment ("# @part load-file: reads
// a file", in the comment syntax of the language) and runs until the next anchor. Instead of line
// numbers, which change with every edit, the model names parts: it replaces a part by giving its
// anchor id and the id of the part that follows it, and the extension does the splicing.

const PID = '[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*';
const ANCHOR = new RegExp(
  '^[ \\t]*(?:\\/\\/+|#+|--+|\\/\\*+|<!--|;+|%+|"|\'|\\*)[ \\t]*@part[ \\t]+(' + PID + ')[ \\t]*(?::|-|–|—)?[ \\t]*(.*?)[ \\t]*(?:\\*\\/|-->)?[ \\t]*$'
);

// { id, desc } when the line is an anchor comment, else null.
function isAnchor(line) {
  const m = ANCHOR.exec(String(line));
  return m ? { id: m[1], desc: m[2] } : null;
}

// Parts of the code: { id, desc, start, end, n, anchor }. start is the anchor's line index, end is
// exclusive. Lines before the first anchor form one implicit part "top" (anchor: false).
function findParts(lines) {
  const marks = [];
  lines.forEach((l, i) => {
    const a = isAnchor(l);
    if (a) marks.push({ id: a.id, desc: a.desc, start: i, anchor: true });
  });
  if (!marks.length || marks[0].start > 0) marks.unshift({ id: 'top', desc: '', start: 0, anchor: false });
  marks.forEach((m, k) => {
    m.end = k + 1 < marks.length ? marks[k + 1].start : lines.length;
    m.n = m.end - m.start;
  });
  return marks;
}

// Largest part the extension accepts, derived from the long-code threshold.
const partLimit = (longMin) => Math.max(20, Math.round((Number(longMin) || 100) * 0.6));

// Is the code ready for part-based editing? { ok, problems: [string], parts }.
function anchorReport(lines, limit) {
  const max = limit || 60;
  const parts = findParts(lines);
  const problems = [];
  if (!parts.some((p) => p.anchor)) {
    problems.push('there are no @part comments yet'); // the one implicit part is "too long" by definition
  } else {
    if (!parts[0].anchor) problems.push('the first ' + parts[0].n + ' lines have no @part comment (the code must start with one)');
    const seen = new Set();
    const dupes = new Set();
    for (const p of parts) {
      if (!p.anchor) continue;
      if (seen.has(p.id)) dupes.add(p.id);
      seen.add(p.id);
    }
    if (dupes.size) problems.push('these ids are used twice: ' + [...dupes].join(', '));
    for (const p of parts) {
      if (p.n > max) problems.push('part "' + p.id + '" is ' + p.n + ' lines long (the limit is ' + max + ')');
    }
  }
  return { ok: problems.length === 0, problems, parts };
}

// Give a repeated id a new one (a-2, a-3, ...) by changing only the id inside the comment.
function dedupeAnchors(lines) {
  const parts = findParts(lines).filter((p) => p.anchor);
  const taken = new Set(parts.map((p) => p.id)); // new ids must not collide with any id already there
  const seen = new Set();
  const out = lines.slice();
  const renamed = [];
  for (const p of parts) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      continue;
    }
    let k = 2;
    while (taken.has(p.id + '-' + k)) k++;
    const nid = p.id + '-' + k;
    taken.add(nid);
    seen.add(nid);
    out[p.start] = out[p.start].replace(/(@part[ \t]+)[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/, (_m, a) => a + nid);
    renamed.push({ from: p.id, to: nid });
  }
  return { lines: out, renamed };
}

// The list of parts, one per line: "  id (N lines): description".
function partIndex(lines) {
  const ps = findParts(lines);
  if (!ps.some((p) => p.anchor)) return '  (no @part comments yet)';
  return ps.map((p) => '  ' + p.id + ' (' + p.n + ' lines)' + (p.desc ? ': ' + p.desc : '')).join('\n');
}

// The message of the annotate pass: code without (enough) anchors, as a numbered listing.
function annotateUser(lang, s) {
  const l = lang ? ' (' + lang + ')' : '';
  return (
    'Annotate' + l + ': add @part comments so the code is split into parts of about 15 to 40 lines.\n' +
    'What is missing: ' + s.problems.join('; ') + '.\n\n' +
    'Snapshot ' + s.id + ' (' + s.lines.length + ' lines):\n' + numberLines(s.lines)
  );
}

// The "Edit" message. s.lines given -> the whole code goes out; s.now given -> the snapshot is
// already in the conversation, so only a pointer and the current list of parts go out.
function partUser(lang, instr, s) {
  const l = lang ? ' (' + lang + ')' : '';
  const head = 'Edit' + l + ': ' + instr + '\n\n';
  if (s.lines) {
    const k = findParts(s.lines).length;
    return head + 'Snapshot ' + s.id + ' (' + s.lines.length + ' lines, ' + k + ' part' + (k === 1 ? '' : 's') + '):\n' + s.lines.join('\n');
  }
  return (
    head + 'Snapshot ' + s.id + ' is unchanged since earlier in this conversation (' + s.now.length +
    ' lines now, your edits applied). Parts now:\n' + partIndex(s.now)
  );
}

// Answer to "@@ view ...": the current text of the named parts, or of everything.
function viewParts(sid, lines, ids) {
  const whole = !ids.length || ids.some((i) => /^(all|everything|\*)$/i.test(i));
  if (whole) {
    return { whole: true, text: 'Snapshot ' + sid + ', all ' + lines.length + ' lines, current text:\n' + lines.join('\n') };
  }
  const parts = findParts(lines);
  const out = ids.map((id) => {
    const p = parts.find((x) => x.anchor && x.id === id);
    return p
      ? 'Snapshot ' + sid + ', part "' + id + '", current text:\n' + lines.slice(p.start, p.end).join('\n')
      : 'There is no part "' + id + '". Parts now:\n' + partIndex(lines);
  });
  return { whole: false, text: out.join('\n\n') };
}

const PHUNK = /^@@[ \t]*(replace|insert|delete|view)\b(.*)$/i;

// Parse a reply in the part format. Anything before the first header is ignored.
//   @@ replace ID .. NEXT      new lines replace part ID (NEXT = the part that follows it, or END)
//   @@ insert after ID .. NEXT new part(s) go after part ID (also: insert before ID)
//   @@ delete ID .. NEXT       remove part ID
//   @@ view ID [ID...]         ask to see parts / "@@ view" for everything
// Returns { hunks: [{ type, pos, id, next, ids, body }] }.
function parsePartPatch(raw) {
  const hunks = [];
  let cur = null;
  for (const l of stripThink(String(raw)).replace(/\r\n/g, '\n').split('\n')) {
    const m = PHUNK.exec(l);
    if (m) {
      const type = m[1].toLowerCase();
      let rest = m[2].replace(/\|.*$/, '').replace(/@@\s*$/, '');
      let pos = null;
      if (type === 'insert') {
        const pm = /^\s*(after|before)\b/i.exec(rest);
        pos = pm ? pm[1].toLowerCase() : 'after';
        if (pm) rest = rest.slice(pm[0].length);
      }
      let ids = [...rest.matchAll(new RegExp('@part[ \\t]+(' + PID + ')', 'g'))].map((x) => x[1]);
      if (!ids.length) ids = (rest.match(new RegExp(PID, 'g')) || []).filter((w) => !/^(to|until|through|part|the)$/i.test(w));
      ids = ids.map((w) => (/^end$/i.test(w) ? 'END' : w));
      cur = { type, pos, id: ids[0] || null, next: type === 'view' ? '' : ids[1] || '', ids, body: [] };
      hunks.push(cur);
    } else if (cur) {
      cur.body.push(l);
    }
  }
  for (const h of hunks) h.body = h.type === 'view' || h.type === 'delete' ? [] : cleanBody(h.body);
  return { hunks };
}

const isBlank = (l) => String(l).trim() === '';

// Check part hunks against the code as it is now. Returns { ops } or { errors: [string] }.
function resolvePartHunks(lines, hunks) {
  const parts = findParts(lines);
  const errors = [];
  const ops = [];
  const tried = new Map();
  const index = () => 'Parts now:\n' + partIndex(lines);
  hunks.forEach((h, k) => {
    const what = 'hunk ' + (k + 1) + ' (' + h.type + (h.pos ? ' ' + h.pos : '') + ' ' + (h.id || '?') + (h.next ? ' .. ' + h.next : '') + ')';
    if (!h.id) return errors.push(what + ': no part id.\n' + index());
    const i = parts.findIndex((p) => p.anchor && p.id === h.id);
    if (i < 0) return errors.push(what + ': there is no part "' + h.id + '".\n' + index());
    const p = parts[i];
    const real = i + 1 < parts.length ? parts[i + 1].id : 'END';
    if (h.next && !(h.type === 'insert' && h.pos === 'before') && h.next !== real) {
      return errors.push(
        what + ': ' + (real === 'END' ? '"' + h.id + '" is the last part, nothing follows it' : 'the part after "' + h.id + '" is "' + real + '"') + ', not "' + h.next + '".\n' + index()
      );
    }
    const real_body = h.body.some((l) => !isBlank(l));
    if (h.type === 'delete') {
      if (parts.length === 1) return errors.push(what + ': this is the only part, it cannot be deleted.');
      if (tried.has(p.id)) return errors.push(what + ': part "' + p.id + '" is already changed by hunk ' + tried.get(p.id) + '.');
      tried.set(p.id, k + 1);
      return ops.push({ type: 'delete', id: p.id, start: p.start, end: p.end, body: [] });
    }
    if (!real_body) {
      return errors.push(what + ': no new lines after the header' + (h.type === 'replace' ? ' (use delete to remove a part).' : '.'));
    }
    let body = h.body.slice();
    while (body.length && isBlank(body[body.length - 1])) body.pop();
    while (body.length && isBlank(body[0])) body.shift();
    if (h.type === 'replace') {
      if (tried.has(p.id)) return errors.push(what + ': part "' + p.id + '" is already changed by hunk ' + tried.get(p.id) + '.');
      tried.set(p.id, k + 1);
      if (!isAnchor(body[0])) body.unshift(lines[p.start]); // the part keeps its own anchor
      let tb = 0;
      while (tb < p.n - 1 && isBlank(lines[p.end - 1 - tb])) tb++;
      return ops.push({ type: 'replace', id: p.id, start: p.start, end: p.end, body: body.concat(Array(tb).fill('')) });
    }
    // insert
    if (!isAnchor(body[0])) return errors.push(what + ': the new lines must start with an @part comment that names the new part.');
    const at = h.pos === 'before' ? p.start : p.end;
    const lead = at > 0 && !isBlank(lines[at - 1]) ? [''] : [];
    const trail = at < lines.length ? [''] : [];
    ops.push({ type: 'insert', id: p.id, at, k, body: lead.concat(body, trail) });
  });
  return errors.length ? { errors } : { ops };
}

// Apply resolved part ops, all against the same (current) code. Returns the new lines.
function applyPartOps(lines, ops) {
  const L = lines.slice();
  const pos = (o) => (o.type === 'insert' ? o.at : o.start);
  const order = ops
    .map((o, i) => ({ o, i }))
    .sort((x, y) => {
      if (pos(x.o) !== pos(y.o)) return pos(y.o) - pos(x.o); // bottom first, so positions stay valid
      const kx = x.o.type === 'insert' ? 1 : 0;
      const ky = y.o.type === 'insert' ? 1 : 0;
      if (kx !== ky) return kx - ky; // a part starting here is replaced first, the insert then lands before it
      return y.i - x.i;
    });
  for (const { o } of order) {
    if (o.type === 'insert') L.splice(o.at, 0, ...o.body);
    else L.splice(o.start, o.end - o.start, ...o.body);
  }
  return L;
}

// Annotate hunks may only add @part comment lines. Returns { ops } (for applyHunks) or { errors }.
function resolveAnnotations(lines, hunks) {
  const errors = [];
  for (const [k, h] of hunks.entries()) {
    const what = 'hunk ' + (k + 1) + ' (' + h.type + ' ' + (h.a === null ? '?' : h.a) + ')';
    if (h.type !== 'insert') {
      errors.push(what + ': only "@@ insert N | ..." is allowed here. Add @part comments; do not change the code.');
      continue;
    }
    h.body = h.body.filter((l) => !isBlank(l));
    const bad = h.body.find((l) => !isAnchor(l));
    if (!h.body.length) errors.push(what + ': no @part comment after the header.');
    else if (bad !== undefined) errors.push(what + ': every new line must be an @part comment, not "' + bad.trim().slice(0, 60) + '".');
  }
  return errors.length ? { errors } : resolveHunks(lines, hunks);
}

module.exports = {
  stripBlankEdges,
  numberLines,
  countLines,
  parsePatch,
  resolveHunks,
  applyHunks,
  isAnchor,
  findParts,
  anchorReport,
  dedupeAnchors,
  partIndex,
  partLimit,
  annotateUser,
  partUser,
  viewParts,
  parsePartPatch,
  resolvePartHunks,
  applyPartOps,
  resolveAnnotations,
  clean,
  stripThink,
  isPrivateHost,
  isTailscaleHost,
  checkEndpoint,
  extractText,
  extractDelta,
  createSSEParser,
  createThinkSplitter,
  reasoningParams,
  extractUsage,
  fmtTokens,
  estimateTokens,
  sameCode,
  memoryUser,
  middleOut,
  fitIndent
};
