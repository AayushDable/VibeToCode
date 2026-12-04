const vscode = require('vscode');
const {
  clean,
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
} = require('./lib');

const SECRET_KEY = 'prompttocode.apiKey';

let lastQuery = '';
let lastInstruction = '';

const QUICK_SHOTS = [
  { role: 'user', content: 'json string to object' },
  { role: 'assistant', content: 'json.loads()' },
  { role: 'user', content: 'datetime now as DDMMYY HH:MM:SS' },
  {
    role: 'assistant',
    content: 'from datetime import datetime\n\nprint(datetime.now().strftime("%d%m%y %H:%M:%S"))'
  }
];

const SHOTS = [
  { role: 'user', content: 'def add(a, b):\n    # adds numbers\n    return a' },
  { role: 'assistant', content: 'def add(a, b):\n    return a + b' },
  { role: 'user', content: '// reverse a string\nfunction rev(s) {}' },
  {
    role: 'assistant',
    content: "function rev(s) {\n  return s.split('').reverse().join('');\n}"
  }
];

const REWRITE_SHOTS = [
  {
    role: 'user',
    content: 'Instruction: add a docstring\n\nCode:\ndef add(a, b):\n    return a + b'
  },
  {
    role: 'assistant',
    content: 'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b'
  },
  {
    role: 'user',
    content:
      'Instruction: simplify\n\nCode:\ndef is_even(x):\n    if x % 2 == 0:\n        return True\n    else:\n        return False'
  },
  { role: 'assistant', content: 'def is_even(x):\n    return x % 2 == 0' },
  {
    role: 'user',
    content: 'Instruction: add a similar line for c\n\nCode:\na = load(path_a)\nb = load(path_b)'
  },
  {
    role: 'assistant',
    content: 'a = load(path_a)\nb = load(path_b)\nc = load(path_c)'
  },
  {
    role: 'user',
    content: 'Instruction: safe implementation\n\nCode:\nvalue = int(text)'
  },
  {
    role: 'assistant',
    content:
      'def safe_int(s, default=0):\n    try:\n        return int(s)\n    except (TypeError, ValueError):\n        return default\n\nvalue = safe_int(text)'
  }
];

// ---- conversation memory ----
// Flat [user, assistant, user, assistant, ...]. Only successful exchanges are stored, and
// only the final code (never the reasoning). Lives in memory: gone on window reload.
let history = [];
let lastUsage = null; // { prompt, cached } of the last request; null after a clear
const calibs = new Map(); // real tokens per estimated token, learned from usage, kept per model
const calibFor = (model) => calibs.get(String(model)) || 1;

// Which model a request goes to. 'fast' = the everyday model (Ctrl+I), 'strong' = the
// heavier one (Ctrl+Shift+I). Both share endpoint, key and conversation history.
function tierConfig(c, tier) {
  if (tier === 'strong') {
    return {
      tier,
      model: String(c.get('strongModel') || '').trim(),
      effort: c.get('strongReasoningEffort'),
      effortSetting: 'prompttocode.strongReasoningEffort',
      label: 'Strong'
    };
  }
  return {
    tier: 'fast',
    model: String(c.get('model') || '').trim(),
    effort: c.get('reasoningEffort'),
    effortSetting: 'prompttocode.reasoningEffort',
    label: 'Fast'
  };
}

let memItem = null;

function getMemItem() {
  if (!memItem) {
    memItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 900);
    memItem.command = 'prompttocode.memoryMenu';
  }
  return memItem;
}

// Refresh the bottom-right context indicator. Shown only while memory is on.
function updateMemoryStatus() {
  const c = vscode.workspace.getConfiguration('prompttocode');
  const item = getMemItem();
  if (!c.get('conversationMemory') || c.get('showMemoryStatus') === false) {
    item.hide();
    return;
  }
  const ctxTokens = Number(c.get('memoryContextTokens')) || 32000;
  const lastReply = history.length ? history[history.length - 1].content : '';
  let used;
  let real = false;
  if (lastUsage && history.length) {
    // what the last request sent, plus the reply that is now part of the history
    used = lastUsage.prompt + estimateTokens([{ content: lastReply }]) * calibFor(lastUsage.model);
    real = true;
  } else {
    used = estimateTokens([{ content: memorySystem(c) }, ...MEMORY_SHOTS, ...history]) * calibFor(tierConfig(c, 'fast').model);
  }
  const pct = Math.round((used / ctxTokens) * 100);
  const cachedPct =
    lastUsage && lastUsage.cached !== null && lastUsage.prompt > 0
      ? Math.round((lastUsage.cached / lastUsage.prompt) * 100)
      : null;
  item.text =
    '$(comment-discussion) ' + (real ? '' : '~') + fmtTokens(used) + ' / ' + fmtTokens(ctxTokens) +
    (cachedPct !== null ? ' · ' + cachedPct + '% cached' : '');
  item.tooltip =
    'PromptToCode conversation memory\n' +
    (real && lastUsage.model ? 'Last request: ' + lastUsage.model + '\n' : '') +
    history.length / 2 + ' exchange(s) remembered\n' +
    'Context: ' + (real ? '' : '~') + Math.round(used) + ' of ' + ctxTokens + ' tokens (' + pct + '%)' +
    (real ? '' : ' (estimate: the server has not reported usage yet)') + '\n' +
    'Oldest-middle exchanges are dropped past 80%.\n' +
    (cachedPct !== null
      ? 'Last request: ' + cachedPct + '% of the input came from the provider cache.\n'
      : lastUsage
        ? 'This server does not report cached tokens.\n'
        : '') +
    'Click for options.';
  item.backgroundColor =
    pct >= 70 && vscode.ThemeColor ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  item.show();
}

function pairsOf(a) {
  const r = [];
  for (let i = 0; i + 1 < a.length; i += 2) r.push([a[i].content, a[i + 1].content]);
  return r;
}

// Examples in the memory-mode message format. Fixed text, so they are part of the stable
// start of every request (which is what a prompt cache needs).
const MEMORY_SHOTS = (() => {
  const out = [];
  const add = (u, a) => out.push({ role: 'user', content: u }, { role: 'assistant', content: a });
  for (const [q, a] of pairsOf(QUICK_SHOTS)) add(memoryUser('quick', 'python', { text: q }), a);
  pairsOf(SHOTS).forEach(([code, a], i) =>
    add(memoryUser('implement', ['python', 'javascript'][i] || 'python', { code }), a)
  );
  for (const [u, a] of pairsOf(REWRITE_SHOTS)) {
    const m = u.match(/^Instruction: ([\s\S]*?)\n\nCode:\n([\s\S]*)$/);
    add(memoryUser('rewrite', 'python', { instr: m[1], code: m[2] }), a);
  }
  // Follows the previous example's reply, so it shows what "unchanged" means.
  add(
    memoryUser('rewrite', 'python', { instr: 'add type hints' }, true),
    'def safe_int(s: str, default: int = 0) -> int:\n    try:\n        return int(s)\n    except (TypeError, ValueError):\n        return default\n\nvalue = safe_int(text)'
  );
  return out;
})();

// One system prompt for all three kinds of request (it must not change between requests).
function memorySystem(c) {
  return (
    'You are a code-editing assistant inside a code editor. This is one ongoing conversation: ' +
    'earlier requests and your replies are context, so "make it shorter" or "now add X" refers to ' +
    'the code you last wrote. Each user message starts with its kind.\n' +
    '- Command: ' + c.get('systemPrompt') + '\n' +
    '- Implement: ' + c.get('implementPrompt') + '\n' +
    '- Rewrite: ' + c.get('rewritePrompt') + '\n' +
    'If a Rewrite message says its code is "(unchanged from your previous reply)", the code is ' +
    'exactly what you replied last. The language is given in parentheses. Reply with only the ' +
    'resulting code, no explanation, no markdown.'
  );
}

// Build and send one request, either independent (memory off: exactly the old behavior)
// or as the next turn of the conversation. kind: 'quick' | 'implement' | 'rewrite'.
async function converse(ctx, kind, lang, p, hooks, tier = 'fast') {
  const c = vscode.workspace.getConfiguration('prompttocode');
  const tc = tierConfig(c, tier);
  hooks = { ...hooks, model: tc.model, effort: tc.effort, effortSetting: tc.effortSetting };
  if (!c.get('conversationMemory')) {
    const L = lang ? ' Language: ' + lang + '.' : '';
    if (kind === 'quick') return llm(ctx, c.get('systemPrompt') + L, p.text, QUICK_SHOTS, hooks);
    if (kind === 'implement') return llm(ctx, c.get('implementPrompt') + L, p.code, SHOTS, hooks);
    return llm(
      ctx,
      c.get('rewritePrompt') + L,
      'Instruction: ' + p.instr + '\n\nCode:\n' + p.code,
      REWRITE_SHOTS,
      hooks
    );
  }

  const system = memorySystem(c);
  // Same code as the assistant's last reply (re-selected, maybe re-indented)? Then don't
  // send it a second time.
  const last = history.length ? history[history.length - 1].content : null;
  const unchanged = kind === 'rewrite' && last !== null && sameCode(p.code, last);
  const user = memoryUser(kind, lang, p, unchanged);

  // Estimates are scaled by what the server's own token counts told us (calib), so the
  // 80% rule follows the real tokenizer once a request has reported usage.
  const limit = Math.floor((Number(c.get('memoryContextTokens')) || 32000) * 0.8) / calibFor(tc.model);
  const fixed = estimateTokens([{ content: system }, ...MEMORY_SHOTS, { content: user }]);
  const before = history.length;
  history = middleOut(history, { limit, fixedTokens: fixed });
  if (history.length < before && vscode.window.setStatusBarMessage) {
    const n = (before - history.length) / 2;
    vscode.window.setStatusBarMessage(
      'PromptToCode: context full, dropped ' + n + ' exchange' + (n === 1 ? '' : 's') + ' from the middle of the conversation',
      6000
    );
  }

  let usage = null;
  const sentEstimate = estimateTokens([{ content: system }, ...MEMORY_SHOTS, ...history, { content: user }]);
  const out = await llm(ctx, system, user, MEMORY_SHOTS, { ...hooks, onUsage: (u) => (usage = u) }, history);
  if (out) history.push({ role: 'user', content: user }, { role: 'assistant', content: out });
  if (usage && usage.prompt > 0) {
    calibs.set(tc.model, Math.min(2.5, Math.max(0.4, usage.prompt / sentEstimate)));
    lastUsage = { ...usage, model: tc.model };
  } else {
    lastUsage = null;
  }
  updateMemoryStatus();
  return out;
}

// Key lives in VS Code's SecretStorage (OS keychain) and nowhere else.
async function getKey(ctx) {
  return (await ctx.secrets.get(SECRET_KEY)) || '';
}

// Status bar item (bottom right) that shows the model's reasoning as it streams in.
let statusItem = null;
let reasoningLog = null;

function getStatus() {
  if (!statusItem) {
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
    statusItem.command = 'prompttocode.showReasoning';
  }
  return statusItem;
}

function getLog() {
  if (!reasoningLog) reasoningLog = vscode.window.createOutputChannel('PromptToCode Reasoning');
  return reasoningLog;
}

// Last bit of the reasoning on one line, so the newest thinking is what you see.
function tail(text, n) {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > n ? '…' + one.slice(-n) : one;
}

function createReporter(show) {
  const item = getStatus();
  let reasoning = '';
  let phase = 'wait';
  let last = 0;
  const paint = () => {
    if (!show) return;
    item.text =
      phase === 'code'
        ? '$(sync~spin) PromptToCode: writing code…'
        : '$(sync~spin) ' + (reasoning ? 'Thinking: ' + tail(reasoning, 70) : 'PromptToCode: waiting…');
    item.tooltip = reasoning
      ? 'Reasoning (click for full text)\n\n' + tail(reasoning, 600)
      : 'Waiting for the model…';
    item.show();
  };
  paint();
  return {
    reasoning(t) {
      if (!t) return;
      reasoning += t;
      getLog().append(t);
      const now = Date.now();
      if (now - last > 80) {
        last = now;
        paint();
      }
    },
    code() {
      if (phase !== 'code') {
        phase = 'code';
        paint();
      }
    },
    done() {
      item.hide();
    },
    get text() {
      return reasoning;
    }
  };
}

// Endpoints that refused stream_options, so we stop sending it to them.
const noStreamOptions = new Set();

async function llm(ctx, system, user, shots = [], hooks = {}, past = []) {
  const c = vscode.workspace.getConfiguration('prompttocode');
  const key = await getKey(ctx);
  const check = checkEndpoint(c.get('apiBase'), key, { allowTailscale: c.get('allowTailscale') === true });
  if (check.error) throw new Error(check.error);

  const idleMs = Math.max(5, Number(c.get('timeoutSeconds')) || 120) * 1000;
  const temp = c.get('temperature');

  const ctl = new AbortController();
  let timedOut = false;
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, idleMs);
  };
  if (hooks.token && hooks.token.onCancellationRequested) {
    hooks.token.onCancellationRequested(() => ctl.abort());
  }

  const body = {
    model: hooks.model || c.get('model'),
    messages: [{ role: 'system', content: system }, ...shots, ...past, { role: 'user', content: user }],
    stream: true
  };
  // Ask for token usage in the stream (standard OpenAI-style option). A few servers reject
  // it; those are remembered for the session and asked again without it.
  if (!noStreamOptions.has(check.url)) body.stream_options = { include_usage: true };
  // No cap unless the user set one: thinking counts against it, so any small cap makes a
  // reasoning model run dry before it writes the code.
  const cap = Number(c.get('implementMaxTokens')) || 0;
  if (cap > 0) body.max_tokens = cap;
  if (typeof temp === 'number' && temp >= 0) body.temperature = temp;
  Object.assign(body, reasoningParams(c.get('apiBase'), 'effort' in hooks ? hooks.effort : c.get('reasoningEffort')));

  let content = '';
  let reasoning = '';
  let usage = null;
  const split = createThinkSplitter();
  const take = (d) => {
    if (d.reasoning) {
      reasoning += d.reasoning;
      if (hooks.onReasoning) hooks.onReasoning(d.reasoning);
    }
    if (d.content) {
      const o = split.feed(d.content);
      if (o.reasoning) {
        reasoning += o.reasoning;
        if (hooks.onReasoning) hooks.onReasoning(o.reasoning);
      }
      if (o.content) {
        content += o.content;
        if (hooks.onContent) hooks.onContent(o.content);
      }
    }
  };

  try {
    arm();
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetch(check.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(key ? { Authorization: 'Bearer ' + key } : {})
          },
          body: JSON.stringify(body),
          signal: ctl.signal
        });
      } catch (e) {
        if (timedOut) throw new Error('Timed out: no response for ' + idleMs / 1000 + 's.');
        if (e && e.name === 'AbortError') throw new Error('Cancelled.');
        throw new Error('Could not reach the endpoint: ' + (e && e.message ? e.message : e));
      }
      if (res.ok) break;
      // Never show the key on screen, even if a server echoes it back in an error.
      let b = await res.text();
      if (key) b = b.split(key).join('***');
      if (attempt === 0 && body.stream_options && /stream_options|include_usage/i.test(b)) {
        noStreamOptions.add(check.url);
        delete body.stream_options;
        continue;
      }
      throw new Error(res.status + ' ' + b.slice(0, 200));
    }

    const type = res.headers.get('content-type') || '';
    if (/event-stream/i.test(type) && res.body) {
      let streamError = null;
      const sse = createSSEParser((j) => {
        if (j && j.error) {
          streamError = (j.error.message || JSON.stringify(j.error)).toString();
          return;
        }
        usage = extractUsage(j) || usage;
        take(extractDelta(j));
      });
      const dec = new TextDecoder();
      try {
        for await (const chunk of res.body) {
          arm();
          sse.feed(dec.decode(chunk, { stream: true }));
        }
        sse.feed(dec.decode());
      } catch (e) {
        if (timedOut) throw new Error('Timed out: stream stalled for ' + idleMs / 1000 + 's.');
        if (e && e.name === 'AbortError') throw new Error('Cancelled.');
        throw new Error('Connection lost: ' + (e && e.message ? e.message : e));
      }
      sse.end();
      if (streamError) {
        if (key) streamError = streamError.split(key).join('***');
        throw new Error(streamError.slice(0, 200));
      }
    } else {
      // Server ignored stream:true and sent one JSON body.
      let j;
      try {
        j = await res.json();
      } catch (e) {
        if (timedOut) throw new Error('Timed out: no response for ' + idleMs / 1000 + 's.');
        if (ctl.signal.aborted) throw new Error('Cancelled.');
        throw new Error('Unexpected response from the endpoint.');
      }
      if (extractText(j) === null) throw new Error('Unexpected response from the endpoint.');
      usage = extractUsage(j);
      take(extractDelta(j));
    }
    const rest = split.flush();
    if (rest.reasoning) {
      reasoning += rest.reasoning;
      if (hooks.onReasoning) hooks.onReasoning(rest.reasoning);
    }
    content += rest.content;
  } finally {
    clearTimeout(timer);
  }

  if (usage && hooks.onUsage) hooks.onUsage(usage);
  const out = clean(content);
  if (!out && reasoning) {
    throw new Error(
      'The model used its whole token budget thinking and wrote no code. Lower "' + (hooks.effortSetting || 'prompttocode.reasoningEffort') + '", or set "prompttocode.implementMaxTokens" to 0.'
    );
  }
  return out;
}

async function run(ed, work, title = 'Thinking...') {
  const sel = ed.selection;
  const doc = ed.document;
  // VS Code bumps this number on every change to the document. It is compared again after
  // the model answers, to notice edits made during the wait.
  const versionBefore = doc.version;
  const show = vscode.workspace.getConfiguration('prompttocode').get('showReasoning') !== false;
  getLog().clear();
  const rep = createReporter(show);
  let out;
  try {
    out = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_p, token) => work({ token, onReasoning: rep.reasoning, onContent: rep.code })
    );
  } finally {
    rep.done();
  }
  if (!out) throw new Error('Empty response');

  // The selection (sel) was taken before the wait. If the file changed meanwhile, that range
  // may now point at different text, so insert nothing rather than overwrite the wrong code.
  if (doc.version !== versionBefore) {
    vscode.window.showWarningMessage(
      'PromptToCode: the file changed while the model was working, so nothing was inserted. Run it again.'
    );
    return;
  }

  const startLine = doc.lineAt(sel.start.line).text;
  const prefix = startLine.slice(0, sel.start.character);
  // Selection begins at or inside the indentation -> we own the whole indent, so the
  // replaced range grows to column 0 and every line (including the first) gets indented.
  const inIndent = /^[ \t]*$/.test(prefix);

  // Indentation of the block being replaced: its first non-blank line, otherwise the cursor line.
  let base = startLine.match(/^[ \t]*/)[0];
  for (let n = sel.start.line; n <= sel.end.line; n++) {
    const t = doc.lineAt(n).text;
    if (t.trim() !== '') {
      base = t.match(/^[ \t]*/)[0];
      break;
    }
  }

  const opts = ed.options || {};
  const text = fitIndent(out, {
    base,
    firstInline: !inIndent,
    tabSize: opts.tabSize,
    insertSpaces: opts.insertSpaces === false || opts.insertSpaces === 'false' ? false : true
  });
  const range = inIndent
    ? new vscode.Range(new vscode.Position(sel.start.line, 0), sel.end)
    : sel;
  // edit() resolves to false when VS Code refused the change (read-only or closed file).
  const applied = await ed.edit((b) => b.replace(range, text));
  if (!applied) {
    vscode.window.showWarningMessage(
      'PromptToCode: VS Code could not apply the edit (the file may be read-only or closed). Nothing was changed.'
    );
  }
}

async function askFlow(ctx, tier) {
  const ed = vscode.window.activeTextEditor;
  const c = vscode.workspace.getConfiguration('prompttocode');
  const tc = tierConfig(c, tier);
  if (!tc.model) {
    // Strong model not set: say so, never quietly use the fast model instead.
    if (tier === 'strong') {
      const btn = 'Open Setting';
      const pick = await vscode.window.showWarningMessage(
        'PromptToCode: no strong model set. Choose one in "prompttocode.strongModel" to use Ctrl+Shift+I.',
        btn
      );
      if (pick === btn) await vscode.commands.executeCommand('workbench.action.openSettings', 'prompttocode.strongModel');
    } else {
      vscode.window.showErrorMessage('PromptToCode: no model set. Choose one in "prompttocode.model".');
    }
    return;
  }
  const title = 'PromptToCode · ' + (tier === 'strong' ? 'Strong · ' : '') + tc.model;
  const progress = tier === 'strong' ? 'Thinking (' + tc.model + ')...' : 'Thinking...';
  try {
    // Mode 2: text is highlighted -> replace the selection.
    //   instruction typed  -> rewrite the code that way
    //   empty Enter        -> treat the selection as a stub and implement it
    //   Esc                -> cancel
    if (ed && !ed.selection.isEmpty) {
      const code = ed.document.getText(ed.selection);
      const lang = ed.document.languageId;
      const instr = await vscode.window.showInputBox({
        prompt: 'What should I do with the selected code? Leave the box empty to implement it.',
        placeHolder: 'e.g. add a docstring, simplify, use a list comprehension',
        title,
        value: lastInstruction,
        valueSelection: [0, lastInstruction.length]
      });
      if (instr === undefined) return;
      if (instr.trim()) {
        lastInstruction = instr.trim();
        if (c.get('copyQueryToClipboard')) await vscode.env.clipboard.writeText(lastInstruction);
        await run(ed, (h) => converse(ctx, 'rewrite', lang, { instr: instr.trim(), code }, h, tier), progress);
      } else {
        await run(ed, (h) => converse(ctx, 'implement', lang, { code }, h, tier), progress);
      }
      return;
    }

    // Mode 1: nothing highlighted -> small box, insert the command.
    const q = await vscode.window.showInputBox({
      prompt: 'What command?',
      placeHolder: 'json string to object',
      title,
      value: lastQuery,
      valueSelection: [0, lastQuery.length]
    });
    if (!q) return;
    lastQuery = q;
    if (c.get('copyQueryToClipboard')) await vscode.env.clipboard.writeText(q);
    const lang = ed ? ed.document.languageId : '';
    if (ed) {
      await run(ed, (h) => converse(ctx, 'quick', lang, { text: q }, h, tier), progress);
    } else {
      const out = await converse(ctx, 'quick', lang, { text: q }, {}, tier);
      await vscode.env.clipboard.writeText(out);
      vscode.window.showInformationMessage('Copied: ' + out);
    }
  } catch (e) {
    vscode.window.showErrorMessage('PromptToCode: ' + e.message);
  }
}

async function pickEffort(key, label) {
  const c = vscode.workspace.getConfiguration('prompttocode');
  const cur = String(c.get(key) || '').trim();
  const presets = [
    { label: 'Model default', description: 'send nothing', value: '' },
    { label: 'minimal', value: 'minimal' },
    { label: 'low', value: 'low' },
    { label: 'medium', value: 'medium' },
    { label: 'high', value: 'high' },
    { label: 'Custom…', description: 'type any value your provider supports', value: null }
  ];
  const pick = await vscode.window.showQuickPick(
    presets.map((p) => ({ ...p, picked: p.value === cur })),
    {
      title: label + 'easoning effort (now ' + (cur || 'model default') + ')',
      placeHolder: 'How hard should the model think? Not every model supports every level.'
    }
  );
  if (!pick) return;
  let v = pick.value;
  if (v === null) {
    const x = await vscode.window.showInputBox({
      prompt: 'Reasoning effort, sent exactly as typed (e.g. low, medium, high, xhigh). Empty = model default.',
      value: cur
    });
    if (x === undefined) return;
    v = x.trim();
  }
  await c.update(key, v, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(
    'PromptToCode: ' + label.toLowerCase() + 'easoning effort ' + (v ? 'set to "' + v + '".' : 'reset to the model default.')
  );
}

exports.activate = (ctx) => {
  updateMemoryStatus();
  if (vscode.workspace.onDidChangeConfiguration) {
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('prompttocode')) updateMemoryStatus();
      })
    );
  }
  ctx.subscriptions.push(
    vscode.commands.registerCommand('prompttocode.setApiKey', async () => {
      const v = await vscode.window.showInputBox({
        prompt: 'API key (stored in your OS keychain). Leave empty to remove it.',
        password: true,
        ignoreFocusOut: true
      });
      if (v === undefined) return;
      if (v.trim()) {
        await ctx.secrets.store(SECRET_KEY, v.trim());
        vscode.window.showInformationMessage('PromptToCode: API key saved.');
      } else {
        await ctx.secrets.delete(SECRET_KEY);
        vscode.window.showInformationMessage('PromptToCode: API key removed.');
      }
    }),

    vscode.commands.registerCommand('prompttocode.setReasoningEffort', () => pickEffort('reasoningEffort', 'R')),

    vscode.commands.registerCommand('prompttocode.setStrongReasoningEffort', () => pickEffort('strongReasoningEffort', 'Strong r')),

    vscode.commands.registerCommand('prompttocode.clearMemory', () => {
      const n = history.length / 2;
      history = [];
      lastUsage = null;
      updateMemoryStatus();
      vscode.window.showInformationMessage(
        'PromptToCode: memory cleared' + (n ? ' (' + n + ' exchange' + (n === 1 ? '' : 's') + ').' : '.')
      );
    }),

    vscode.commands.registerCommand('prompttocode.memoryMenu', async () => {
      const c = vscode.workspace.getConfiguration('prompttocode');
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Clear memory', description: history.length / 2 + ' exchange(s)', id: 'clear' },
          { label: 'Set context size…', description: 'now ' + (c.get('memoryContextTokens') || 32000) + ' tokens', id: 'size' },
          { label: 'Turn memory off', id: 'off' }
        ],
        { title: 'PromptToCode conversation memory' }
      );
      if (!pick) return;
      if (pick.id === 'clear') return vscode.commands.executeCommand('prompttocode.clearMemory');
      if (pick.id === 'off') return vscode.commands.executeCommand('prompttocode.toggleMemory');
      const v = await vscode.window.showInputBox({
        prompt: "Your model's context window, in tokens",
        value: String(c.get('memoryContextTokens') || 32000),
        validateInput: (x) => (/^\d+$/.test(x.trim()) && Number(x) >= 1000 ? undefined : 'Enter a whole number, at least 1000')
      });
      if (v === undefined) return;
      await c.update('memoryContextTokens', Number(v.trim()), vscode.ConfigurationTarget.Global);
      updateMemoryStatus();
    }),

    vscode.commands.registerCommand('prompttocode.toggleMemory', async () => {
      const c = vscode.workspace.getConfiguration('prompttocode');
      const on = !c.get('conversationMemory');
      await c.update('conversationMemory', on, vscode.ConfigurationTarget.Global);
      updateMemoryStatus();
      vscode.window.showInformationMessage('PromptToCode: conversation memory ' + (on ? 'on.' : 'off.'));
    }),

    vscode.commands.registerCommand('prompttocode.showReasoning', () => getLog().show(true)),

    vscode.commands.registerCommand('prompttocode.ask', () => askFlow(ctx, 'fast')),

    vscode.commands.registerCommand('prompttocode.askStrong', () => askFlow(ctx, 'strong'))
  );
};

exports.deactivate = () => {
  if (statusItem) statusItem.dispose();
  if (reasoningLog) reasoningLog.dispose();
  if (memItem) memItem.dispose();
};
