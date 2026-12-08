const vscode = require('vscode');
const {
  stripBlankEdges,
  stripThink,
  countLines,
  parsePatch,
  resolveHunks,
  applyHunks,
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
const { createObserver, NULL_REC, diffStat, describeDiff, hostOf } = require('./observer');
const { createObserverView, VIEW_ID } = require('./observer-view');

const SECRET_KEY = 'vibetocode.apiKey';

let lastQuery = '';
let lastInstruction = '';

// Agent Observer: records what each request does so the sidebar can show it. Nothing is
// recorded until the observer is opened (VibeToCode: Open Agent Observer).
const obs = createObserver();
let obsView = null;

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
      effortSetting: 'vibetocode.strongReasoningEffort',
      label: 'Strong'
    };
  }
  return {
    tier: 'fast',
    model: String(c.get('model') || '').trim(),
    effort: c.get('reasoningEffort'),
    effortSetting: 'vibetocode.reasoningEffort',
    label: 'Fast'
  };
}

// Long-code snapshots (memory mode). One per long piece of code the model has been shown:
//   lines   current text, as a list of lines (the model's part edits are applied to it)
//   chain   the messages in `history` that give the model this snapshot: the full code it was
//           shown and every later exchange about it. If any of them has been trimmed away the model
//           can no longer reconstruct the snapshot, so it is sent again in full.
let snapshots = [];
let snapSeq = 0;
const MAX_SNAPSHOTS = 4;
const MAX_ROUNDS = 4; // model calls per request (view requests and corrections included)
const snapInContext = (sn) => sn.chain.length > 0 && sn.chain.every((m) => history.includes(m));

let memItem = null;

function getMemItem() {
  if (!memItem) {
    memItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 900);
    memItem.command = 'vibetocode.memoryMenu';
  }
  return memItem;
}

// Refresh the bottom-right context indicator. Shown only while memory is on.
function updateMemoryStatus() {
  const c = vscode.workspace.getConfiguration('vibetocode');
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
    'VibeToCode conversation memory\n' +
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

// What the observer's "Right now" panel shows: memory, how full the context is, snapshots.
function observerState() {
  const c = vscode.workspace.getConfiguration('vibetocode');
  const mem = c.get('conversationMemory') === true;
  const limit = Number(c.get('memoryContextTokens')) || 32000;
  const fast = tierConfig(c, 'fast');
  let used = 0;
  let real = false;
  if (mem) {
    if (lastUsage && history.length) {
      used = lastUsage.prompt + estimateTokens([{ content: history[history.length - 1].content }]) * calibFor(lastUsage.model);
      real = true;
    } else {
      used = estimateTokens([{ content: memorySystem(c) }, ...MEMORY_SHOTS, ...history]) * calibFor(fast.model);
    }
  }
  return {
    memory: mem,
    exchanges: Math.floor(history.length / 2),
    used,
    limit,
    pct: Math.round((used / limit) * 100),
    real,
    snapshots: snapshots.map((s) => ({ id: s.id, lang: s.lang || '', lines: s.lines.length, parts: findParts(s.lines).length, inContext: snapInContext(s) })),
    longLines: Number(c.get('longCodeLines')) || 0,
    fast: fast.model,
    strong: tierConfig(c, 'strong').model
  };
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

// ---- long-code mode: protocol text and examples ----
const PART_PROMPT =
  'Edit (long code): the message holds the code split into parts. A part starts with an anchor comment ' +
  'such as "# @part load-file: reads a file" (in the comment style of the language) and runs until the next anchor. ' +
  'Do NOT rewrite the code. Reply with ONLY hunks, each starting with a header line:\n' +
  '@@ replace ID .. NEXT\n' +
  '@@ insert after ID .. NEXT\n' +
  '@@ delete ID .. NEXT\n' +
  'ID is the id of a part and NEXT the id of the part that follows it (END for the last part): it is checked, ' +
  'so a wrong id is caught. After a header come the new lines (none for delete). replace swaps the whole part, so ' +
  'give all of its lines, starting with its own @part comment. insert adds new parts after part ID ("insert before ID" ' +
  'puts them before it); every new part starts with its own @part comment with a new unique id. Keep parts at about ' +
  '15 to 40 lines: split a part that grows. Write new lines in the same indentation style. Change as little as ' +
  'possible: keep every other part, do everything the original did, and if you add a helper also add the line that ' +
  'calls it. Never change a part twice in one reply. No explanation, no markdown, no blank line between hunks.\n' +
  'To read parts first, reply with only "@@ view ID" (several ids allowed, or "@@ view" for all of the code); ' +
  'the current text comes back and then you reply with hunks.';
const PART_MEMORY_NOTE =
  ' If an Edit message says the snapshot is unchanged, it is the snapshot as you last left it: your earlier ' +
  'hunks are applied, and the list of parts shows how it looks now. Use "@@ view ID" for the text of a part you need.';
const ANNOTATE_PROMPT =
  'Annotate (long code): the message holds code without (enough) anchor comments, as a numbered listing, one ' +
  'line per "N| text". Add anchor comments that split it into parts of about 15 to 40 lines, so that single parts ' +
  'can be found and edited later. An anchor is a comment line "@part ID: what the part does" in the comment style ' +
  'of the language (for example "# @part load-file: reads a file"). Start a part at a function, class or section ' +
  'boundary, never inside a statement; put the anchor on its own line above the part (above its decorators and ' +
  'its own comment) and start the code with one. IDs are short, lowercase, letters, digits and hyphens, and unique. ' +
  'Reply with ONLY hunks:\n' +
  '@@ insert N | text of line N\n' +
  '# @part id: description\n' +
  'which adds the comment line(s) after line N (0 = at the top). After "| " copy line N exactly as listed, without ' +
  'its number: it is checked. Line numbers refer to the listing. Do not change, move or delete any code, and keep ' +
  '@part comments that already exist. If the message says what is missing, fix exactly that, and give all hunks for ' +
  'the code again. No explanation, no markdown.';

// Worked turns, built with the same functions the real requests use (and checked while building).
const LONG_DEMO = (() => {
  const raw = [
    'import os', '', 'def load(path):', '    f = open(path)', '    data = f.read()', '    return data',
    '', 'def main():', '    print(load("a.txt"))'
  ];
  const ra = '@@ insert 0\n# @part imports: standard imports\n@@ insert 2\n# @part load-file: reads a file\n@@ insert 7\n# @part main: entry point';
  const ann = resolveAnnotations(raw, parsePatch(ra).hunks);
  if (!ann.ops) throw new Error('annotate demo: ' + ann.errors.join('; '));
  const lines = applyHunks(raw, raw.map(() => 0), ann.ops).lines;
  const ua = annotateUser('python', { id: 'demo', lines: raw, problems: anchorReport(raw).problems });
  const edit = (code, hunks) => {
    const r = resolvePartHunks(code, parsePartPatch(hunks).hunks);
    if (!r.ops) throw new Error('edit demo: ' + r.errors.join('; '));
    return applyPartOps(code, r.ops);
  };
  const r1 =
    '@@ replace load-file .. main\n# @part load-file: reads a file\ndef load(path):\n    with open(path) as f:\n        data = f.read()\n    return data\n' +
    '@@ replace main .. END\n# @part main: entry point\ndef main():\n    print(load("a.txt"))\n    print("done")';
  const u1 = partUser('python', 'close the file properly and print done at the end', { id: 'demo', lines });
  const after = edit(lines, r1);
  const u2 = partUser('python', 'add a helper that counts the lines of a file and use it in main', { id: 'demo', now: after });
  const r2 =
    '@@ insert after load-file .. main\n# @part count-lines: counts the lines of a file\ndef count_lines(path):\n    return len(load(path).splitlines())\n' +
    '@@ replace main .. END\n# @part main: entry point\ndef main():\n    print(count_lines("a.txt"))\n    print("done")';
  edit(after, r2);
  return {
    annotate: [{ role: 'user', content: ua }, { role: 'assistant', content: ra }],
    edit: [
      { role: 'user', content: u1 }, { role: 'assistant', content: r1 },
      { role: 'user', content: u2 }, { role: 'assistant', content: r2 }
    ]
  };
})();
const ANNOTATE_SHOTS = LONG_DEMO.annotate;
const PART_SHOTS = LONG_DEMO.edit.slice(0, 2); // without memory only the first edit turn makes sense
MEMORY_SHOTS.push(...LONG_DEMO.annotate, ...LONG_DEMO.edit);

// One system prompt for all three kinds of request (it must not change between requests).
function memorySystem(c) {
  return (
    'You are a code-editing assistant inside a code editor. This is one ongoing conversation: ' +
    'earlier requests and your replies are context, so "make it shorter" or "now add X" refers to ' +
    'the code you last wrote. Each user message starts with its kind.\n' +
    '- Command: ' + c.get('systemPrompt') + '\n' +
    '- Implement: ' + c.get('implementPrompt') + '\n' +
    '- Rewrite: ' + c.get('rewritePrompt') + '\n' +
    '- ' + PART_PROMPT + PART_MEMORY_NOTE + '\n' +
    '- ' + ANNOTATE_PROMPT + '\n' +
    'If a Rewrite message says its code is "(unchanged from your previous reply)", the code is ' +
    'exactly what you replied last. The language is given in parentheses. Reply with only the ' +
    'resulting code, no explanation, no markdown.'
  );
}

// Drop exchanges from the middle of the history when the next request would not fit.
function trimHistory(system, user, limit, rec = NULL_REC) {
  const fixed = estimateTokens([{ content: system }, ...MEMORY_SHOTS, { content: user }]);
  const before = history.length;
  history = middleOut(history, { limit, fixedTokens: fixed });
  if (history.length < before) {
    const dropped = (before - history.length) / 2;
    rec.note(
      'warn',
      'Context was full: dropped ' + dropped + ' exchange' + (dropped === 1 ? '' : 's') + ' from the middle of the conversation',
      'The next request would have gone past 80% of the context size (' + Math.round(limit) + ' tokens). The first exchange and the newest ones are kept. A long-code snapshot whose code was dropped will be sent again in full.'
    );
  }
  if (history.length < before && vscode.window.setStatusBarMessage) {
    const n = (before - history.length) / 2;
    vscode.window.setStatusBarMessage(
      'VibeToCode: context full, dropped ' + n + ' exchange' + (n === 1 ? '' : 's') + ' from the middle of the conversation',
      6000
    );
  }
}

const KIND_TITLE = { quick: 'Quick command', implement: 'Implement stub', rewrite: 'Rewrite selection' };

// Build and send one request, either independent (memory off: exactly the old behavior)
// or as the next turn of the conversation. kind: 'quick' | 'implement' | 'rewrite'.
async function converse(ctx, kind, lang, p, hooks, tier = 'fast') {
  const c = vscode.workspace.getConfiguration('vibetocode');
  const tc = tierConfig(c, tier);
  hooks = { ...hooks, model: tc.model, effort: tc.effort, effortSetting: tc.effortSetting };
  const rec = hooks.rec || NULL_REC;
  const longMin = Number(c.get('longCodeLines'));
  rec.meta({
    kind,
    tier,
    title: KIND_TITLE[kind],
    model: tc.model,
    effort: String(tc.effort || '').trim(),
    memory: c.get('conversationMemory') === true,
    endpoint: hostOf(c.get('apiBase'))
  });
  if (kind === 'rewrite') {
    const nLines = countLines(p.code);
    if (longMin > 0 && nLines > longMin) {
      rec.meta({ mode: 'long', title: 'Rewrite, long code' });
      rec.note(
        'decision',
        'Selection is ' + nLines + ' lines, over the long-code limit of ' + longMin + ': using anchored-part mode',
        'The code is split into parts by @part comments (added first if they are missing). The model names the parts it changes and sends only their new lines. The extension applies them and builds the full result itself.'
      );
      return converseLong(ctx, c, tc, lang, p, hooks);
    }
    rec.note(
      'info',
      'Selection is ' + nLines + ' lines' + (longMin > 0 ? ', within the long-code limit of ' + longMin : '; long-code mode is off') + ': the model rewrites the whole selection'
    );
  }
  if (!c.get('conversationMemory')) {
    rec.note('info', 'Conversation memory is off: this request stands alone, nothing from earlier requests is sent');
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
  if (rec.on) {
    rec.note('info', 'Conversation memory is on: ' + history.length + ' earlier message' + (history.length === 1 ? '' : 's') + ' go along as history');
    if (kind === 'rewrite') {
      if (unchanged) {
        rec.note(
          'decision',
          'Your selection is the model\'s last reply, so the code is not sent again',
          'The message says "(unchanged from your previous reply)" instead, about ' + p.code.length + ' characters saved.'
        );
      } else if (last === null) {
        rec.note('info', 'Sending the code in full', 'There is no earlier reply in memory to compare with.');
      } else if (/^\s*@@/.test(last)) {
        rec.note('info', 'Sending the code in full', 'The last reply was a set of part edits, not code, so there is nothing to compare the selection with.');
      } else {
        const a = last.split('\n');
        const b = p.code.split('\n');
        rec.note('decision', 'Sending the code in full', 'The selection differs from the model\'s last reply: ' + describeDiff(diffStat(a, b), a.length, b.length) + '.');
      }
    }
  }

  // Estimates are scaled by what the server's own token counts told us (calib), so the
  // 80% rule follows the real tokenizer once a request has reported usage.
  const limit = Math.floor((Number(c.get('memoryContextTokens')) || 32000) * 0.8) / calibFor(tc.model);
  trimHistory(system, user, limit, rec);

  let usage = null;
  const sentEstimate = estimateTokens([{ content: system }, ...MEMORY_SHOTS, ...history, { content: user }]);
  const out = await llm(ctx, system, user, MEMORY_SHOTS, { ...hooks, onUsage: (u) => (usage = u) }, history);
  if (out) {
    history.push({ role: 'user', content: user }, { role: 'assistant', content: out });
    rec.note('info', 'Saved to memory: this request and the reply (history is now ' + history.length + ' messages)');
  }
  if (usage && usage.prompt > 0) {
    calibs.set(tc.model, Math.min(2.5, Math.max(0.4, usage.prompt / sentEstimate)));
    lastUsage = { ...usage, model: tc.model };
  } else {
    lastUsage = null;
  }
  updateMemoryStatus();
  return out;
}

// Long code (more than vibetocode.longCodeLines lines) with an instruction. The code is worked on in
// parts that start with "@part" anchor comments. Code without them is annotated first (the model only
// adds comments, the extension checks them). Then the model gets the code once and answers with the
// parts it changes; we apply that and hand back the whole result. With memory on, the snapshot stays
// in the conversation: asking again about the same code sends only the instruction and the list of
// parts.
async function converseLong(ctx, c, tc, lang, p, hooks) {
  const rec = hooks.rec || NULL_REC;
  const mem = c.get('conversationMemory') === true;
  const code = stripBlankEdges(p.code);
  const system = mem ? memorySystem(c) : PART_PROMPT;
  const shots = mem ? MEMORY_SHOTS : PART_SHOTS;
  const limit = Math.floor((Number(c.get('memoryContextTokens')) || 32000) * 0.8) / calibFor(tc.model);
  const maxPart = partLimit(c.get('longCodeLines'));

  let snap = null;
  let user = '';
  let why = ''; // for the observer: why the code is being sent in full
  if (!mem) {
    rec.note('info', 'Conversation memory is off: the code is sent every time', 'Long-code mode still saves reply tokens, because the model answers with the changed parts only.');
  } else {
    const gone = snapshots.filter((s) => !snapInContext(s));
    if (gone.length) {
      rec.note(
        'warn',
        'Forgot snapshot' + (gone.length === 1 ? ' #' : 's #') + gone.map((s) => s.id).join(', #'),
        'Its code or a later exchange about it was trimmed out of the conversation, so the model can no longer rebuild it.'
      );
    }
    const goneHit = gone.find((s) => sameCode(s.lines.join('\n'), code));
    snapshots = snapshots.filter(snapInContext);
    const hit = snapshots.find((s) => sameCode(s.lines.join('\n'), code));
    if (hit) {
      const u = partUser(lang, p.instr, { id: hit.id, now: hit.lines });
      trimHistory(system, u, limit, rec); // may push the snapshot out of the conversation
      if (snapInContext(hit)) {
        snap = hit;
        user = u;
        if (rec.on) {
          const fullLen = partUser(lang, p.instr, { id: hit.id, lines: hit.lines }).length;
          rec.note(
            'decision',
            'Snapshot #' + hit.id + ' matches your selection and is still in the conversation: sending only your instruction',
            u.length + ' characters instead of about ' + fullLen + ' for the full code. The message carries the current list of parts, so the model knows what the code looks like now.',
            'Parts now:\n' + partIndex(hit.lines)
          );
        }
      } else {
        why = 'Snapshot #' + hit.id + ' matched, but making room for this request trimmed it out of the conversation.';
      }
    } else if (goneHit) {
      why = 'Snapshot #' + goneHit.id + ' matches this code, but it was trimmed out of the conversation, so the model no longer has it.';
    } else if (!snapshots.length) {
      why = gone.length ? 'The snapshots stored earlier were trimmed out of the conversation.' : 'No snapshot is stored yet, so the model has not seen this code.';
    } else if (rec.on) {
      // Closest stored snapshot, to say what changed since (an undo, a manual edit, other code).
      const mine = code.split(/\r?\n/);
      let best = null;
      for (const sn of snapshots) {
        const d = diffStat(sn.lines, mine);
        const size = Math.max(d.oldChanged, d.newChanged);
        if (!best || size < best.size) best = { sn, d, size };
      }
      why =
        'The selection matches none of the ' + snapshots.length + ' stored snapshot' + (snapshots.length === 1 ? '' : 's') + '. Closest is #' + best.sn.id + ': ' +
        describeDiff(best.d, best.sn.lines.length, mine.length) +
        (best.size < mine.length / 2 ? ' (an undo or a manual edit)' : ' (different code)') + '.';
    }
  }
  const fresh = !snap;
  if (fresh) {
    const id = ++snapSeq;
    let lines = code.split(/\r?\n/);
    const dd = dedupeAnchors(lines);
    if (dd.renamed.length) {
      lines = dd.lines;
      rec.note('info', 'Renamed repeated @part ids: ' + dd.renamed.map((x) => x.from + ' to ' + x.to).join(', '), 'Every part needs its own id, because the model addresses parts by id.');
    }
    const report = anchorReport(lines, maxPart);
    if (report.ok) {
      rec.note('info', 'The code already has ' + report.parts.length + ' parts with @part anchors: no annotating needed');
    } else {
      rec.note(
        'decision',
        'The code needs @part anchors first: ' + report.problems.join('; '),
        'The model is asked to add comments only. The extension checks that nothing but @part comments were added, then continues with the anchored code.'
      );
      if (mem) trimHistory(system, annotateUser(lang, { id, lines, problems: report.problems }), limit, rec);
      const ann = await annotatePass(ctx, { system: mem ? system : ANNOTATE_PROMPT, shots: mem ? shots : ANNOTATE_SHOTS, past: mem ? history : [], lang, id, lines, report, maxPart, hooks });
      rec.note(
        'info',
        'Added @part comments: ' + lines.length + ' to ' + ann.lines.length + ' lines, ' + findParts(ann.lines).length + ' parts',
        ann.renamed.length ? 'Repeated ids were renamed: ' + ann.renamed.map((x) => x.from + ' to ' + x.to).join(', ') + '.' : 'This exchange is not kept in the conversation; the anchored code below is what the model works on.',
        'Parts now:\n' + partIndex(ann.lines)
      );
      lines = ann.lines;
    }
    snap = { id, lang, lines, chain: [] };
    user = partUser(lang, p.instr, { id, lines });
    if (mem) trimHistory(system, user, limit, rec);
    rec.note('decision', 'Sending the code in full as snapshot #' + id + ' (' + lines.length + ' lines, ' + findParts(lines).length + ' parts, ' + user.length + ' characters)', mem ? why : '');
  }
  rec.meta({ snapshot: snap.id });

  const res = await patchLoop(ctx, { system, shots, past: mem ? history : [], user, snap, fresh, hooks });
  if (res.renamed.length) {
    rec.note('info', 'Renamed repeated @part ids: ' + res.renamed.map((x) => x.from + ' to ' + x.to).join(', '), 'Every part needs its own id, because the model addresses parts by id.');
  }
  if (mem) {
    history.push(...res.keep);
    snap.lines = res.lines;
    // the chain starts at the newest full copy of the code the model was given
    const from = res.base ? res.keep.indexOf(res.base) : -1;
    snap.chain = from >= 0 ? res.keep.slice(from) : snap.chain.concat(res.keep);
    if (fresh) {
      snapshots.push(snap);
      if (snapshots.length > MAX_SNAPSHOTS) snapshots.shift();
    }
    rec.note(
      'info',
      'Snapshot #' + snap.id + ' is now ' + res.lines.length + ' lines, and it stays in the conversation',
      'If you ask about this result again, only your instruction and this list of parts are sent.',
      'Parts now:\n' + partIndex(res.lines)
    );
    if (res.usage && res.usage.prompt > 0) {
      calibs.set(tc.model, Math.min(2.5, Math.max(0.4, res.usage.prompt / res.sent)));
      lastUsage = { ...res.usage, model: tc.model };
    } else {
      lastUsage = null;
    }
    updateMemoryStatus();
  }
  return res.lines.join('\n');
}

// Ask the model to add @part comments until the code is ready. Hunks are checked (comments only),
// applied to the original listing and the result is checked again; anything missing goes back to the
// model with a note of what it is. Nothing is applied or remembered before it works.
async function annotatePass(ctx, o) {
  const rec = o.hooks.rec || NULL_REC;
  const turn = [{ role: 'user', content: annotateUser(o.lang, { id: o.id, lines: o.lines, problems: o.report.problems }) }];
  let problem = '';
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const last = turn[turn.length - 1];
    const raw = await llm(
      ctx, o.system, last.content, o.shots,
      { ...o.hooks, raw: true },
      [...o.past, ...turn.slice(0, -1)]
    );
    const hunks = parsePatch(raw).hunks;
    const r = hunks.length ? resolveAnnotations(o.lines, hunks) : { errors: ['the reply had no hunks'] };
    let feedback;
    if (r.ops) {
      const out = dedupeAnchors(applyHunks(o.lines, o.lines.map(() => 0), r.ops).lines);
      const rep = anchorReport(out.lines, o.maxPart);
      if (rec.on) {
        rec.patch({
          round: rec.round,
          ok: rep.ok,
          hunks: r.ops.map((op) => ({ type: op.type, range: 'after line ' + op.a, movedTo: 0, add: op.body.length, del: 0, anchor: '' })),
          errors: rep.ok ? [] : rep.problems,
          summary: rep.ok
            ? 'Annotate: ' + r.ops.length + ' comment hunk' + (r.ops.length === 1 ? '' : 's') + ' applied, ' + o.lines.length + ' to ' + out.lines.length + ' lines, ' + rep.parts.length + ' parts.'
            : 'Annotate: not applied, the code would still have a problem. ' + (round < MAX_ROUNDS ? 'It goes back to the model.' : 'No tries left.')
        });
      }
      if (rep.ok) return { lines: out.lines, renamed: out.renamed };
      problem = rep.problems.join('; ');
      feedback = 'With those hunks the code would still have this problem, so nothing was applied. What is missing: ' + problem + '.\nReply again with all hunks for the listing above (its line numbers have not changed).';
    } else {
      problem = r.errors[0];
      if (rec.on) {
        rec.patch({
          round: rec.round,
          ok: false,
          hunks: hunks.map((h) => ({ type: h.type, range: 'after line ' + (h.a === null ? '?' : h.a), movedTo: 0, add: h.body.length, del: 0, anchor: '' })),
          errors: r.errors,
          summary: 'Annotate: nothing was applied. ' + (round < MAX_ROUNDS ? 'The errors go back to the model.' : 'No tries left.')
        });
      }
      feedback = 'Those hunks were not accepted, so nothing was changed:\n- ' + r.errors.join('\n- ') + '\nReply again with all hunks for the listing above (its line numbers have not changed).';
    }
    turn.push({ role: 'assistant', content: raw }, { role: 'user', content: feedback });
  }
  throw new Error('The model could not add @part comments to split the code into parts (' + problem + '). Try again, or use the strong model. Nothing was changed.');
}

// Talk to the model until it has given part hunks that apply cleanly. It may ask to see parts
// ("@@ view"); hunks that do not fit are sent back to it with the real list of parts. Only the useful
// part of the exchange is kept for the conversation: the request, any full view it asked for, and
// the final hunks. Nothing is applied or stored before success.
async function patchLoop(ctx, o) {
  const { snap } = o;
  const rec = o.hooks.rec || NULL_REC;
  const rangeOf = (h) => (h.pos === 'before' ? 'before ' : '') + h.id + (h.next ? ' .. ' + h.next : '');
  const turn = [{ role: 'user', content: o.user }];
  const keep = new Set([turn[0]]);
  let base = o.fresh ? turn[0] : null;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let usage = null;
    const sent = estimateTokens([{ content: o.system }, ...o.shots, ...o.past, ...turn]);
    const last = turn[turn.length - 1];
    const raw = await llm(
      ctx, o.system, last.content, o.shots,
      { ...o.hooks, raw: true, onUsage: (u) => (usage = u) },
      [...o.past, ...turn.slice(0, -1)]
    );
    const asst = { role: 'assistant', content: raw };
    const hunks = parsePartPatch(raw).hunks;
    const views = hunks.filter((h) => h.type === 'view');
    const edits = hunks.filter((h) => h.type !== 'view');

    let problem;
    if (views.length) {
      if (round < MAX_ROUNDS) {
        const v = viewParts(snap.id, snap.lines, views.flatMap((x) => x.ids));
        const wanted = views.flatMap((x) => x.ids);
        rec.view({
          round: rec.round,
          title: 'The model asked to see ' + (v.whole ? 'the whole snapshot' : 'part' + (wanted.length === 1 ? ' ' : 's ') + wanted.join(', ')),
          detail: 'Sent back ' + v.text.length + ' characters of code.' + (v.whole ? ' This full listing stays in the conversation.' : '')
        });
        const answer = { role: 'user', content: v.text };
        turn.push(asst, answer);
        if (v.whole) {
          // The model now has the current code in full: keep it, it is the new base.
          keep.add(asst).add(answer);
          base = answer;
        }
        continue;
      }
      problem = 'it was still asking to view parts';
    } else if (!edits.length) {
      problem = 'its reply had no hunks';
      rec.note('warn', 'The reply had no hunks', 'Asking the model again (call ' + round + ' of ' + MAX_ROUNDS + ' at most).');
      turn.push(asst, { role: 'user', content: 'Your reply had no hunks. Reply with only hunks ("@@ replace ID .. NEXT", "@@ insert after ID .. NEXT", "@@ delete ID .. NEXT") or "@@ view ID".' });
    } else {
      const r = resolvePartHunks(snap.lines, edits);
      if (r.ops) {
        const joined = dedupeAnchors(applyPartOps(snap.lines, r.ops));
        if (rec.on) {
          let add = 0;
          let del = 0;
          const shown = r.ops.map((op, k) => {
            const d = op.type === 'insert' ? 0 : op.end - op.start;
            const a = op.type === 'delete' ? 0 : op.body.length;
            del += d;
            add += a;
            const asked = edits[k];
            return {
              type: op.type,
              range: rangeOf(asked),
              movedTo: 0,
              add: a,
              del: d,
              anchor: asked.next && !(asked.pos === 'before') ? 'next part checked: ' + asked.next : ''
            };
          });
          rec.patch({
            round: rec.round,
            ok: true,
            hunks: shown,
            errors: [],
            summary:
              r.ops.length + ' hunk' + (r.ops.length === 1 ? '' : 's') + ' applied: ' + add + ' line' + (add === 1 ? '' : 's') + ' added, ' + del + ' removed, snapshot ' + snap.lines.length + ' to ' + joined.lines.length + ' lines, ' + findParts(joined.lines).length + ' parts.'
          });
        }
        keep.add(asst);
        return { lines: joined.lines, renamed: joined.renamed, keep: turn.concat(asst).filter((m) => keep.has(m)), base, usage, sent };
      }
      problem = 'its hunks did not fit the code';
      rec.patch({
        round: rec.round,
        ok: false,
        hunks: edits.map((h) => ({ type: h.type, range: rangeOf(h), movedTo: 0, add: h.body.length, del: 0, anchor: '' })),
        errors: r.errors,
        summary: 'Nothing was applied. ' + (round < MAX_ROUNDS ? 'The errors go back to the model with the real list of parts, and it tries again.' : 'No tries left.')
      });
      turn.push(asst, {
        role: 'user',
        content: 'These hunks could not be applied, so nothing was changed:\n- ' + r.errors.join('\n- ') + '\nReply again with all hunks.'
      });
    }
    if (round === MAX_ROUNDS) {
      throw new Error('The model could not produce a usable edit (' + problem + '). Try again, or use the strong model. Nothing was changed.');
    }
  }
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
    statusItem.command = 'vibetocode.showReasoning';
  }
  return statusItem;
}

function getLog() {
  if (!reasoningLog) reasoningLog = vscode.window.createOutputChannel('VibeToCode Reasoning');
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
        ? '$(sync~spin) VibeToCode: writing code…'
        : '$(sync~spin) ' + (reasoning ? 'Thinking: ' + tail(reasoning, 70) : 'VibeToCode: waiting…');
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
  const rec = hooks.rec || NULL_REC;
  const c = vscode.workspace.getConfiguration('vibetocode');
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
  // Observer: what is about to be sent (the key is never part of it), and the reply as it streams.
  rec.request({ system, shots, past, user, model: body.model });
  const seen = rec.reply();
  const split = createThinkSplitter();
  const take = (d) => {
    if (d.reasoning) {
      reasoning += d.reasoning;
      seen.chunk('reasoning', d.reasoning);
      if (hooks.onReasoning) hooks.onReasoning(d.reasoning);
    }
    if (d.content) {
      const o = split.feed(d.content);
      if (o.reasoning) {
        reasoning += o.reasoning;
        seen.chunk('reasoning', o.reasoning);
        if (hooks.onReasoning) hooks.onReasoning(o.reasoning);
      }
      if (o.content) {
        content += o.content;
        seen.chunk('content', o.content);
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
        rec.note('warn', 'The server rejected stream_options, so token usage will not be reported', 'Asking again without it. This endpoint is remembered for the rest of the session.');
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
    if (rest.content) seen.chunk('content', rest.content);
  } catch (e) {
    seen.fail(e && e.message ? e.message : e);
    throw e;
  } finally {
    clearTimeout(timer);
  }

  if (usage && hooks.onUsage) hooks.onUsage(usage);
  const out = hooks.raw ? stripBlankEdges(stripThink(content)) : clean(content);
  seen.done({ raw: content, reasoning, cleaned: out, usage });
  if (!out && reasoning) {
    throw new Error(
      'The model used its whole token budget thinking and wrote no code. Lower "' + (hooks.effortSetting || 'vibetocode.reasoningEffort') + '", or set "vibetocode.implementMaxTokens" to 0.'
    );
  }
  return out;
}

async function run(ed, work, title = 'Thinking...', ask = {}) {
  const sel = ed.selection;
  const doc = ed.document;
  // VS Code bumps this number on every change to the document. It is compared again after
  // the model answers, to notice edits made during the wait.
  const versionBefore = doc.version;
  const show = vscode.workspace.getConfiguration('vibetocode').get('showReasoning') !== false;
  getLog().clear();
  const rep = createReporter(show);

  // Agent Observer record for this request (does nothing unless the observer is recording).
  const selLines = sel.end.line - sel.start.line + 1;
  const rec = obs.begin({
    file: doc.fileName ? String(doc.fileName).split(/[\\/]/).pop() : '',
    lang: doc.languageId,
    selection: sel.isEmpty ? 'cursor on line ' + (sel.start.line + 1) : (selLines === 1 ? 'line ' + (sel.start.line + 1) : 'lines ' + (sel.start.line + 1) + '-' + (sel.end.line + 1)) + ' selected'
  });
  if (ask.you) rec.you(ask.you, ask.detail);
  let finished = false;
  const finish = (status, text, detail, code) => {
    if (finished) return;
    finished = true;
    rec.end(status, text, detail, code);
  };

  let out;
  try {
    try {
      out = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        (_p, token) => work({ token, rec, onReasoning: rep.reasoning, onContent: rep.code })
      );
    } finally {
      rep.done();
    }
    if (!out) throw new Error('Empty response');
    await place(out);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    finish(/^Cancelled\.?$/.test(msg) ? 'cancelled' : 'error', msg);
    throw e;
  }

  async function place(out) {
    // The selection (sel) was taken before the wait. If the file changed meanwhile, that range
    // may now point at different text, so insert nothing rather than overwrite the wrong code.
    if (doc.version !== versionBefore) {
      finish('discarded', 'The file changed while the model was working, so nothing was inserted.', 'The reply is still shown above.');
      vscode.window.showWarningMessage(
        'VibeToCode: the file changed while the model was working, so nothing was inserted. Run it again.'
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
      finish('error', 'VS Code could not apply the edit, so nothing was changed.');
      vscode.window.showWarningMessage(
        'VibeToCode: VS Code could not apply the edit (the file may be read-only or closed). Nothing was changed.'
      );
      return;
    }
    const nNew = text.split('\n').length;
    finish(
      'done',
      sel.isEmpty ? 'Inserted ' + nNew + ' line' + (nNew === 1 ? '' : 's') + ' at the cursor.' : 'Replaced ' + selLines + ' selected line' + (selLines === 1 ? '' : 's') + ' with ' + nNew + '.',
      out !== text ? 'Re-indented to match the code around it.' : '',
      text
    );
  }
}

async function askFlow(ctx, tier) {
  const ed = vscode.window.activeTextEditor;
  const c = vscode.workspace.getConfiguration('vibetocode');
  const tc = tierConfig(c, tier);
  if (!tc.model) {
    // Strong model not set: say so, never quietly use the fast model instead.
    if (tier === 'strong') {
      const btn = 'Open Setting';
      const pick = await vscode.window.showWarningMessage(
        'VibeToCode: no strong model set. Choose one in "vibetocode.strongModel" to use Ctrl+Shift+I.',
        btn
      );
      if (pick === btn) await vscode.commands.executeCommand('workbench.action.openSettings', 'vibetocode.strongModel');
    } else {
      vscode.window.showErrorMessage('VibeToCode: no model set. Choose one in "vibetocode.model".');
    }
    return;
  }
  const title = 'VibeToCode · ' + (tier === 'strong' ? 'Strong · ' : '') + tc.model;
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
        await run(ed, (h) => converse(ctx, 'rewrite', lang, { instr: instr.trim(), code }, h, tier), progress, { you: instr.trim() });
      } else {
        await run(ed, (h) => converse(ctx, 'implement', lang, { code }, h, tier), progress, {
          you: 'Implement the selected stub',
          detail: 'The box was left empty, so the selection is treated as a stub or comment to fill in.'
        });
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
      await run(ed, (h) => converse(ctx, 'quick', lang, { text: q }, h, tier), progress, { you: q });
    } else {
      // No editor open: the answer goes to the clipboard. Still observable.
      const rec = obs.begin({ file: '', lang: '', selection: 'no editor open' });
      rec.you(q);
      let out;
      try {
        out = await converse(ctx, 'quick', lang, { text: q }, { rec }, tier);
      } catch (e) {
        rec.end('error', e && e.message ? e.message : String(e));
        throw e;
      }
      await vscode.env.clipboard.writeText(out);
      rec.end('done', 'Copied the answer to the clipboard.', '', out);
      vscode.window.showInformationMessage('Copied: ' + out);
    }
  } catch (e) {
    vscode.window.showErrorMessage('VibeToCode: ' + e.message);
  }
}

async function pickEffort(key, label) {
  const c = vscode.workspace.getConfiguration('vibetocode');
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
    'VibeToCode: ' + label.toLowerCase() + 'easoning effort ' + (v ? 'set to "' + v + '".' : 'reset to the model default.')
  );
}

exports.activate = (ctx) => {
  updateMemoryStatus();
  obs.setMax(vscode.workspace.getConfiguration('vibetocode').get('observerMaxRuns'));
  obsView = createObserverView(ctx, obs, observerState);
  if (vscode.window.registerWebviewViewProvider) {
    ctx.subscriptions.push(
      vscode.window.registerWebviewViewProvider(VIEW_ID, obsView.provider, { webviewOptions: { retainContextWhenHidden: true } })
    );
  }
  if (vscode.workspace.onDidChangeConfiguration) {
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('vibetocode')) {
          updateMemoryStatus();
          obs.setMax(vscode.workspace.getConfiguration('vibetocode').get('observerMaxRuns'));
          obsView.pushState();
        }
      })
    );
  }
  ctx.subscriptions.push(
    vscode.commands.registerCommand('vibetocode.openObserver', () => obsView.open()),

    vscode.commands.registerCommand('vibetocode.closeObserver', () => obsView.close()),

    vscode.commands.registerCommand('vibetocode.clearObserver', () => obs.clear()),

    vscode.commands.registerCommand('vibetocode.setApiKey', async () => {
      const v = await vscode.window.showInputBox({
        prompt: 'API key (stored in your OS keychain). Leave empty to remove it.',
        password: true,
        ignoreFocusOut: true
      });
      if (v === undefined) return;
      if (v.trim()) {
        await ctx.secrets.store(SECRET_KEY, v.trim());
        vscode.window.showInformationMessage('VibeToCode: API key saved.');
      } else {
        await ctx.secrets.delete(SECRET_KEY);
        vscode.window.showInformationMessage('VibeToCode: API key removed.');
      }
    }),

    vscode.commands.registerCommand('vibetocode.setReasoningEffort', () => pickEffort('reasoningEffort', 'R')),

    vscode.commands.registerCommand('vibetocode.setStrongReasoningEffort', () => pickEffort('strongReasoningEffort', 'Strong r')),

    vscode.commands.registerCommand('vibetocode.clearMemory', () => {
      const n = history.length / 2;
      history = [];
      snapshots = [];
      lastUsage = null;
      updateMemoryStatus();
      obsView.pushState();
      vscode.window.showInformationMessage(
        'VibeToCode: memory cleared' + (n ? ' (' + n + ' exchange' + (n === 1 ? '' : 's') + ').' : '.')
      );
    }),

    vscode.commands.registerCommand('vibetocode.memoryMenu', async () => {
      const c = vscode.workspace.getConfiguration('vibetocode');
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Clear memory', description: history.length / 2 + ' exchange(s)', id: 'clear' },
          { label: 'Set context size…', description: 'now ' + (c.get('memoryContextTokens') || 32000) + ' tokens', id: 'size' },
          { label: 'Turn memory off', id: 'off' }
        ],
        { title: 'VibeToCode conversation memory' }
      );
      if (!pick) return;
      if (pick.id === 'clear') return vscode.commands.executeCommand('vibetocode.clearMemory');
      if (pick.id === 'off') return vscode.commands.executeCommand('vibetocode.toggleMemory');
      const v = await vscode.window.showInputBox({
        prompt: "Your model's context window, in tokens",
        value: String(c.get('memoryContextTokens') || 32000),
        validateInput: (x) => (/^\d+$/.test(x.trim()) && Number(x) >= 1000 ? undefined : 'Enter a whole number, at least 1000')
      });
      if (v === undefined) return;
      await c.update('memoryContextTokens', Number(v.trim()), vscode.ConfigurationTarget.Global);
      updateMemoryStatus();
    }),

    vscode.commands.registerCommand('vibetocode.toggleMemory', async () => {
      const c = vscode.workspace.getConfiguration('vibetocode');
      const on = !c.get('conversationMemory');
      await c.update('conversationMemory', on, vscode.ConfigurationTarget.Global);
      updateMemoryStatus();
      vscode.window.showInformationMessage('VibeToCode: conversation memory ' + (on ? 'on.' : 'off.'));
    }),

    vscode.commands.registerCommand('vibetocode.showReasoning', () => getLog().show(true)),

    vscode.commands.registerCommand('vibetocode.ask', () => askFlow(ctx, 'fast')),

    vscode.commands.registerCommand('vibetocode.askStrong', () => askFlow(ctx, 'strong'))
  );
};

exports.deactivate = () => {
  if (statusItem) statusItem.dispose();
  if (reasoningLog) reasoningLog.dispose();
  if (memItem) memItem.dispose();
  if (obsView) obsView.dispose();
};
