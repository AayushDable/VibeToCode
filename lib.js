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
    return { error: 'prompttocode.apiBase is not a valid URL.' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: 'prompttocode.apiBase must start with https:// or http://.' };
  }
  if (u.username || u.password) {
    return { error: 'Do not put credentials in prompttocode.apiBase. Use "PromptToCode: Set API Key".' };
  }
  const local = isPrivateHost(u.hostname, opts);
  if (u.protocol === 'http:' && !local) {
    return {
      error:
        'Refusing plain http to a non-local host: your code and key would travel unencrypted. Use https.' +
        (isTailscaleHost(u.hostname)
          ? ' This looks like a Tailscale device: turn on "prompttocode.allowTailscale" to allow http to it.'
          : '')
    };
  }
  if (!apiKey && !local) {
    return { error: 'No API key set. Run "PromptToCode: Set API Key".' };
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

module.exports = {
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
