'use strict';
// End-to-end check of extension.js with a fake VS Code (holding a real fake document)
// and a fake LLM server.
const Module = require('module');
const http = require('http');
const assert = require('assert');

const pkg = require('../package.json');
const props = pkg.contributes.configuration.properties;
const settings = {};
for (const [k, v] of Object.entries(props)) settings[k.replace('prompttocode.', '')] = v.default;

// ---- fake vscode ----
const log = { errors: [], infos: [], warnings: [], clipboard: null, inputs: [], opened: null };
let warnAnswer;
let inputAnswer;
let quickAnswer;
let editor = null;
const commands = {};
const secretStore = new Map();
const status = { items: [], shows: 0, log: '', messages: [] };
const itemFor = (cmd) => status.items.find((i) => i.command === cmd);

class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range { constructor(start, end) { this.start = start; this.end = end; } }

const vscodeMock = {
  Position,
  Range,
  workspace: { getConfiguration: () => ({ get: (k) => settings[k], update: async (k, v, target) => { settings[k] = v; log.updated = [k, v, target]; } }) },
  ConfigurationTarget: { Global: 1 },
  window: {
    get activeTextEditor() { return editor; },
    showInputBox: async (o) => { log.inputs.push(o); return typeof inputAnswer === 'function' ? inputAnswer(o) : inputAnswer; },
    withProgress: async (_o, task) => task({}, { onCancellationRequested() {} }),
    createStatusBarItem: () => {
      const it = { text: '', shown: false, show() { this.shown = true; if (this.command === 'prompttocode.showReasoning') status.shows++; }, hide() { this.shown = false; }, dispose() {} };
      status.items.push(it);
      return it;
    },
    setStatusBarMessage: (m) => { status.messages.push(m); },
    createOutputChannel: () => ({ append: (t) => { status.log += t; }, clear() { status.log = ''; }, show() {}, dispose() {} }),
    showQuickPick: async (items, o) => { log.pickTitle = o.title; return typeof quickAnswer === 'function' ? quickAnswer(items) : quickAnswer; },
    showErrorMessage: (m) => log.errors.push(m),
    showInformationMessage: (m) => log.infos.push(m),
    showWarningMessage: async (m, ...btns) => { log.warnings.push(m); return typeof warnAnswer === 'function' ? warnAnswer(btns) : undefined; }
  },
  commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; }, executeCommand: (id, ...a) => { if (id === 'workbench.action.openSettings') { log.opened = a[0]; return; } return commands[id](); } },
  env: { clipboard: { writeText: async (t) => { log.clipboard = t; } } },
  ProgressLocation: { Notification: 15 },
  ThemeColor: class { constructor(id) { this.id = id; } },
  StatusBarAlignment: { Left: 1, Right: 2 }
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...r) { return req === 'vscode' ? 'vscode' : origResolve.call(this, req, ...r); };
require.cache['vscode'] = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeMock };

// A fake editor over a real string. `r` = [startLine, startCol, endLine, endCol]; omitted = cursor at end.
function makeEditor(docText, r, lang = 'python', opts = {}) {
  const ed = { text: docText, options: { insertSpaces: true, tabSize: 4, ...opts } };
  const off = (p) => {
    const ls = ed.text.split('\n');
    let o = 0;
    for (let i = 0; i < p.line; i++) o += ls[i].length + 1;
    return o + p.character;
  };
  ed.document = {
    version: 1,
    languageId: lang,
    lineAt: (n) => ({ text: ed.text.split('\n')[n] }),
    getText: (rg) => ed.text.slice(off(rg.start), off(rg.end))
  };
  const ls = docText.split('\n');
  const [sl, sc, el, ec] = r || [ls.length - 1, ls[ls.length - 1].length, ls.length - 1, ls[ls.length - 1].length];
  ed.selection = { start: new Position(sl, sc), end: new Position(el, ec), isEmpty: sl === el && sc === ec };
  ed.edit = async (cb) => {
    if (ed.failEdit) return false; // simulates VS Code refusing the edit
    cb({ replace: (rg, t) => { const s = off(rg.start); const e = off(rg.end); ed.text = ed.text.slice(0, s) + t + ed.text.slice(e); } });
    ed.document.version++; // like VS Code, every applied edit bumps the version
    return true;
  };
  return ed;
}

// ---- fake LLM server ----
let requests = [];
let handler = (req, res) => { res.end(JSON.stringify({ choices: [{ message: { content: 'x' } }] })); };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => { requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || '{}') }); handler(req, res); });
});

const ctx = {
  subscriptions: [],
  secrets: { get: async (k) => secretStore.get(k), store: async (k, v) => void secretStore.set(k, v), delete: async (k) => void secretStore.delete(k) }
};

function reset() { status.messages = []; status.shows = 0; status.log = ''; requests = []; log.errors = []; log.infos = []; log.warnings = []; log.opened = null; log.clipboard = null; log.inputs = []; }
const reply = (content) => (req, res) => res.end(JSON.stringify({ choices: [{ message: { content } }] }));
let pass = 0;
async function t(name, fn) { reset(); try { await fn(); pass++; console.log('ok   -', name); } catch (e) { console.log('FAIL -', name, '\n      ', e.message); process.exitCode = 1; } }
const sse = (events) => (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let i = 0;
  const next = () => {
    if (i >= events.length) { res.write('data: [DONE]\n\n'); return res.end(); }
    const e = events[i++];
    res.write('data: ' + (typeof e === 'string' ? e : JSON.stringify(e)) + '\n\n');
    setTimeout(next, 5);
  };
  next();
};
const delta = (d) => ({ choices: [{ delta: d }] });
const ask = () => commands['prompttocode.ask']();
const askStrong = () => commands['prompttocode.askStrong']();

server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  require('../extension.js').activate(ctx);
  settings.apiBase = base;
  settings.model = 'test-model';

  // ---------- quick box (nothing highlighted) ----------
  await t('quick box: inserts cleaned answer inline, correct request shape', async () => {
    handler = reply('```python\njson.loads()\n```');
    editor = makeEditor('x = ');
    inputAnswer = 'json string to object';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(editor.text, 'x = json.loads()');
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].url, '/v1/chat/completions');
    assert.strictEqual(requests[0].body.model, 'test-model');
    const msgs = requests[0].body.messages;
    assert.strictEqual(msgs[0].role, 'system');
    assert.strictEqual(msgs[msgs.length - 1].content, 'json string to object');
  });

  await t('quick box on an indented empty line: every line keeps the indent, blank lines stay empty', async () => {
    handler = reply('from datetime import datetime\n\nprint(datetime.now())');
    editor = makeEditor('def f():\n    ');
    inputAnswer = 'now';
    await ask();
    assert.strictEqual(editor.text, 'def f():\n    from datetime import datetime\n\n    print(datetime.now())');
  });

  await t('local server without a key: no Authorization header sent', async () => {
    handler = reply('ok');
    editor = makeEditor('');
    inputAnswer = 'anything';
    await ask();
    assert.strictEqual(requests[0].headers.authorization, undefined);
  });

  await t('Set API Key stores in SecretStorage and it is used as Bearer', async () => {
    inputAnswer = '  sk-test-123  ';
    await commands['prompttocode.setApiKey']();
    assert.strictEqual(secretStore.get('prompttocode.apiKey'), 'sk-test-123');
    assert.strictEqual(log.inputs[0].password, true);
    handler = reply('ok');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(requests[0].headers.authorization, 'Bearer sk-test-123');
  });

  // ---------- highlight mode ----------
  const CLASS_DOC = 'class A:\n    def add(a, b):\n        pass';

  await t('implement (empty Enter), selection starts at column 0 of an indented line', async () => {
    handler = reply('def add(a, b):\n    return a + b');
    editor = makeEditor(CLASS_DOC, [1, 0, 2, 12]);
    inputAnswer = '';
    await ask();
    assert.strictEqual(editor.text, 'class A:\n    def add(a, b):\n        return a + b');
    assert.strictEqual(log.inputs.length, 1, 'box opens in selection mode');
    assert.ok(/empty/i.test(log.inputs[0].prompt), 'visible label explains the empty box');
    assert.ok(/finished code/.test(requests[0].body.messages[0].content), 'implement prompt used');
  });

  await t('implement, selection starts after the indentation: same result', async () => {
    handler = reply('def add(a, b):\n    return a + b');
    editor = makeEditor(CLASS_DOC, [1, 4, 2, 12]);
    inputAnswer = '';
    await ask();
    assert.strictEqual(editor.text, 'class A:\n    def add(a, b):\n        return a + b');
  });

  await t('instruction: rewrite prompt, instruction + code sent, model-indented reply is re-fitted', async () => {
    handler = reply('    def add(a, b):\n        """Add."""\n        return a + b');
    editor = makeEditor('class A:\n    def add(a, b):\n        return a + b', [1, 0, 2, 20]);
    inputAnswer = '  add a docstring ';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    const m = requests[0].body.messages;
    assert.ok(/rewrite code/i.test(m[0].content), 'rewrite prompt used');
    assert.ok(/keep every original line/i.test(m[0].content), 'prompt tells the model to keep the original code when adding');
    assert.ok(m.some((x) => /add a similar line/.test(x.content)), 'add-example is included');
    assert.ok(/assigning the same variable/i.test(m[0].content), 'prompt requires the call site when adding a helper');
    assert.ok(m.some((x) => /value = safe_int\(text\)/.test(x.content)), 'helper + call-site example is included');
    const last = m[m.length - 1].content;
    assert.ok(last.startsWith('Instruction: add a docstring\n\nCode:\n'), last);
    assert.ok(last.includes('return a + b'));
    assert.strictEqual(editor.text, 'class A:\n    def add(a, b):\n        """Add."""\n        return a + b');
  });

  await t('REPORTED BUG: selection starting on a whitespace-only line does not shift the rest', async () => {
    // line 0 is blank but holds 5 stray spaces; code is at column 0
    handler = reply('class Cfg:\n    sk_prods = 1\n    x = 2');
    editor = makeEditor('     \nsk_prods = 1\nx = 2', [0, 0, 2, 5]);
    inputAnswer = 'store these cleanly';
    await ask();
    assert.strictEqual(editor.text, 'class Cfg:\n    sk_prods = 1\n    x = 2');
  });

  await t('reply that is itself indented, inside a top-level selection: nothing drifts', async () => {
    handler = reply('     class QueryRequest:\n         question: str\n\n     class Q:\n         pass');
    editor = makeEditor('a = 1\nb = 2', [0, 0, 1, 5]);
    inputAnswer = 'wrap';
    await ask();
    assert.strictEqual(editor.text, 'class QueryRequest:\n    question: str\n\nclass Q:\n    pass');
  });

  await t('tab-indented file: result uses tabs', async () => {
    handler = reply('for i in y:\n    print(i)');
    editor = makeEditor('if x:\n\tpass', [1, 0, 1, 5], 'python', { insertSpaces: false, tabSize: 4 });
    inputAnswer = 'loop';
    await ask();
    assert.strictEqual(editor.text, 'if x:\n\tfor i in y:\n\t\tprint(i)');
  });

  await t('last instruction is prefilled (selected) on the next highlight, and clipboard copy works', async () => {
    settings.copyQueryToClipboard = true;
    handler = reply('a');
    editor = makeEditor('a', [0, 0, 0, 1]);
    inputAnswer = (o) => { assert.strictEqual(o.value, 'loop'); assert.deepStrictEqual(o.valueSelection, [0, 4]); return 'simplify'; };
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(log.clipboard, 'simplify');

    // next time the box shows the newest one
    editor = makeEditor('a', [0, 0, 0, 1]);
    inputAnswer = (o) => { assert.strictEqual(o.value, 'simplify'); return ''; };
    log.clipboard = 'sentinel';
    await ask();
    assert.strictEqual(log.clipboard, 'sentinel', 'empty Enter must not clobber the clipboard');
    settings.copyQueryToClipboard = false;
  });

  await t('highlight + Esc: cancels, no request, code untouched', async () => {
    editor = makeEditor('keep', [0, 0, 0, 4]);
    inputAnswer = undefined;
    await ask();
    assert.strictEqual(requests.length, 0);
    assert.strictEqual(editor.text, 'keep');
  });

  await t('highlight + instruction + server error: code untouched', async () => {
    handler = (req, res) => { res.statusCode = 500; res.end('boom'); };
    editor = makeEditor('keep', [0, 0, 0, 4]);
    inputAnswer = 'simplify';
    await ask();
    assert.ok(/500/.test(log.errors[0]));
    assert.strictEqual(editor.text, 'keep');
  });

  // ---------- the file changes while the model is working ----------
  await t('file edited during the request: nothing inserted, warning shown, user text kept', async () => {
    handler = (req, res) => {
      // the user types at the top of the file while the model is still answering
      editor.text = 'NEW LINE\n' + editor.text;
      editor.document.version++;
      reply('b')(req, res);
    };
    editor = makeEditor('keep', [0, 0, 0, 4]);
    inputAnswer = 'simplify';
    await ask();
    assert.strictEqual(editor.text, 'NEW LINE\nkeep', 'must not overwrite anything');
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(log.warnings.length, 1);
    assert.ok(/file changed/i.test(log.warnings[0]));
  });

  await t('file unchanged during the request: inserts as normal, no warning', async () => {
    handler = reply('b');
    editor = makeEditor('keep', [0, 0, 0, 4]);
    inputAnswer = 'simplify';
    await ask();
    assert.strictEqual(editor.text, 'b');
    assert.deepStrictEqual(log.warnings, []);
  });

  await t('VS Code refuses the edit (edit() returns false): warning shown, text untouched', async () => {
    handler = reply('b');
    editor = makeEditor('keep', [0, 0, 0, 4]);
    editor.failEdit = true;
    inputAnswer = 'simplify';
    await ask();
    assert.strictEqual(editor.text, 'keep');
    assert.strictEqual(log.warnings.length, 1);
    assert.ok(/could not apply/i.test(log.warnings[0]));
  });

  // ---------- errors and safety ----------
  await t('key never appears in error messages (server echoes it back)', async () => {
    handler = (req, res) => { res.statusCode = 401; res.end('bad key: ' + req.headers.authorization); };
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(log.errors.length, 1);
    assert.ok(!log.errors[0].includes('sk-test-123'), 'KEY LEAKED: ' + log.errors[0]);
    assert.ok(log.errors[0].startsWith('PromptToCode: 401'), log.errors[0]);
  });

  await t('server 500 -> error shown, nothing inserted', async () => {
    handler = (req, res) => { res.statusCode = 500; res.end('boom'); };
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    assert.ok(/500/.test(log.errors[0]));
    assert.strictEqual(editor.text, 'keep');
  });

  await t('malformed JSON shape -> clear error, nothing inserted', async () => {
    handler = (req, res) => res.end(JSON.stringify({ nope: true }));
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    assert.ok(/Unexpected response/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, 'keep');
  });

  await t('empty model reply -> error, nothing inserted', async () => {
    handler = reply('   ');
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    assert.ok(/Empty/.test(log.errors[0]));
    assert.strictEqual(editor.text, 'keep');
  });

  await t('unreachable endpoint -> friendly error', async () => {
    settings.apiBase = 'http://127.0.0.1:9/v1';
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(/Could not reach/.test(log.errors[0]), log.errors[0]);
    settings.apiBase = base;
  });

  await t('public https host + no key -> blocked BEFORE any request', async () => {
    secretStore.clear();
    settings.apiBase = 'https://openrouter.ai/api/v1';
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(/API key/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(requests.length, 0);
  });

  await t('http to a public host WITH a key -> refused, key not sent anywhere', async () => {
    secretStore.set('prompttocode.apiKey', 'sk-secret');
    settings.apiBase = 'http://10.evil.com/v1';
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(/http/i.test(log.errors[0]), log.errors[0]);
  });

  await t('Tailscale address over http: refused by default with a hint, no request made', async () => {
    secretStore.set('prompttocode.apiKey', 'sk-secret');
    settings.apiBase = 'http://100.101.102.103:11434/v1';
    settings.allowTailscale = false;
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(/allowTailscale/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(requests.length, 0);
  });

  await t('Tailscale setting on: passes the endpoint check (request is attempted)', async () => {
    const realFetch = global.fetch;
    let seenUrl = null;
    global.fetch = async (u) => { seenUrl = u; throw new Error('stubbed: no real network in tests'); };
    try {
      settings.allowTailscale = true;
      settings.apiBase = 'http://100.101.102.103:9/v1';
      editor = makeEditor('');
      inputAnswer = 'q';
      await ask();
    } finally {
      global.fetch = realFetch;
      settings.allowTailscale = false;
      settings.apiBase = base;
    }
    // it got past the safety check and tried to send to exactly the configured address
    assert.strictEqual(seenUrl, 'http://100.101.102.103:9/v1/chat/completions');
    assert.ok(!/Refusing|allowTailscale/.test(log.errors[0] || ''), log.errors[0]);
  });

  await t('empty key input removes the stored key', async () => {
    inputAnswer = '';
    await commands['prompttocode.setApiKey']();
    assert.strictEqual(secretStore.has('prompttocode.apiKey'), false);
  });

  await t('cancelling the quick box does nothing (no request)', async () => {
    settings.apiBase = base;
    editor = makeEditor('keep');
    inputAnswer = undefined;
    await ask();
    assert.strictEqual(requests.length, 0);
    assert.strictEqual(editor.text, 'keep');
  });

  await t('no editor open -> answer goes to clipboard', async () => {
    handler = reply('json.dumps()');
    editor = null;
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(log.clipboard, 'json.dumps()');
  });


  // ---------- reasoning models ----------
  await t('reasoning stream (reasoning_content then content): code inserted, reasoning shown, request streams with headroom', async () => {
    handler = sse([
      delta({ role: 'assistant', content: '', reasoning_content: 'The user wants ' }),
      delta({ reasoning_content: 'json parsing, so ' }),
      delta({ reasoning_content: 'json.loads.' }),
      delta({ content: 'json.' }),
      delta({ content: 'loads()' })
    ]);
    editor = makeEditor('x = ');
    inputAnswer = 'json string to object';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(editor.text, 'x = json.loads()');
    assert.strictEqual(requests[0].body.stream, true);
    assert.ok(!('max_tokens' in requests[0].body), 'no token cap by default');
    assert.strictEqual(status.log, 'The user wants json parsing, so json.loads.');
    assert.ok(status.shows > 0, 'status bar was shown');
    assert.strictEqual(itemFor('prompttocode.showReasoning').shown, false, 'status bar hidden when done');
  });

  await t('OpenRouter style: reasoning field + reasoning_details are not double counted', async () => {
    handler = sse([
      delta({ reasoning: 'think ', reasoning_details: [{ type: 'reasoning.text', text: 'think ' }] }),
      delta({ content: 'a = 1' })
    ]);
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(status.log, 'think ');
    assert.strictEqual(editor.text, 'a = 1');
  });

  await t('inline <think> tags split across chunks go to reasoning, not into the code', async () => {
    handler = sse([
      delta({ content: '<thi' }),
      delta({ content: 'nk>plan it</th' }),
      delta({ content: 'ink>\n```python\nx = 1\n```' })
    ]);
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(editor.text, 'x = 1');
    assert.strictEqual(status.log, 'plan it');
  });

  await t('non-streaming JSON with reasoning_content still works', async () => {
    handler = (req, res) => res.end(JSON.stringify({ choices: [{ message: { content: '<think>hmm</think>y = 2', reasoning_content: 'deep' } }] }));
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(editor.text, 'y = 2');
    assert.strictEqual(status.log, 'deephmm');
  });

  await t('thinking ate the whole budget (no content) -> helpful error, nothing inserted', async () => {
    handler = sse([delta({ reasoning_content: 'still thinking...' })]);
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    assert.ok(/reasoningEffort/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, 'keep');
  });

  await t('error event inside the stream -> shown, key scrubbed, nothing inserted', async () => {
    secretStore.set('prompttocode.apiKey', 'sk-abc');
    handler = sse([delta({ reasoning: 'x' }), { error: { message: 'rate limited sk-abc' } }]);
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    assert.ok(/rate limited \*\*\*/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, 'keep');
    secretStore.clear();
  });

  await t('showReasoning=false: status bar never shown, code still inserted; temperature=-1 is omitted', async () => {
    settings.showReasoning = false;
    settings.temperature = -1;
    handler = sse([delta({ reasoning_content: 'secret thoughts' }), delta({ content: 'z = 3' })]);
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    settings.showReasoning = true;
    settings.temperature = 0.1;
    assert.strictEqual(editor.text, 'z = 3');
    assert.strictEqual(status.shows, 0);
    assert.ok(!('temperature' in requests[0].body));
  });

  await t('rewrite of a selection works with a reasoning model too', async () => {
    handler = sse([delta({ reasoning_content: 'ok' }), delta({ content: 'def f():\n    return 1' })]);
    editor = makeEditor('def f(): return 1', [0, 0, 0, 17]);
    inputAnswer = 'expand';
    await ask();
    assert.strictEqual(editor.text, 'def f():\n    return 1');
  });

  await t('an explicit implementMaxTokens is still honoured', async () => {
    settings.implementMaxTokens = 700;
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    settings.implementMaxTokens = 0;
    assert.strictEqual(requests[0].body.max_tokens, 700);
  });

  await t('reasoning effort empty -> nothing extra sent', async () => {
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(!('reasoning_effort' in requests[0].body) && !('reasoning' in requests[0].body));
  });

  await t('Set Reasoning Effort: preset saved globally and sent as reasoning_effort (OpenAI-style)', async () => {
    quickAnswer = (items) => items.find((i) => i.value === 'high');
    await commands['prompttocode.setReasoningEffort']();
    assert.deepStrictEqual(log.updated, ['reasoningEffort', 'high', 1]);
    assert.ok(/model default/.test(log.pickTitle), log.pickTitle);
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.strictEqual(requests[0].body.reasoning_effort, 'high');
    assert.ok(!('reasoning' in requests[0].body));
  });

  await t('OpenRouter endpoint gets reasoning:{effort} instead (key present, request blocked locally is fine: checked via lib)', async () => {
    const { reasoningParams } = require('../lib');
    assert.deepStrictEqual(reasoningParams('https://openrouter.ai/api/v1', 'low'), { reasoning: { effort: 'low' } });
    assert.deepStrictEqual(reasoningParams('http://localhost:11434/v1', 'low'), { reasoning_effort: 'low' });
    assert.deepStrictEqual(reasoningParams('https://openrouter.ai/api/v1', '  '), {});
  });

  await t('Set Reasoning Effort: custom value is sent exactly as typed; Model default clears it; Esc changes nothing', async () => {
    quickAnswer = (items) => items.find((i) => i.value === null);
    inputAnswer = ' xhigh ';
    await commands['prompttocode.setReasoningEffort']();
    assert.strictEqual(settings.reasoningEffort, 'xhigh');
    quickAnswer = (items) => items.find((i) => i.value === '');
    await commands['prompttocode.setReasoningEffort']();
    assert.strictEqual(settings.reasoningEffort, '');
    log.updated = null;
    quickAnswer = undefined;
    await commands['prompttocode.setReasoningEffort']();
    assert.strictEqual(log.updated, null);
  });

  // ---------- conversation memory ----------
  const HTML_V1 = '<html>\n  <body>v1</body>\n</html>';
  const HTML_V2 = '<html>\n  <body>v2 fancy</body>\n</html>';
  const sent = (i) => requests[i].body.messages;

  await t('memory OFF: no history is ever sent (each request independent)', async () => {
    settings.conversationMemory = false;
    handler = reply('a = 1');
    editor = makeEditor('');
    inputAnswer = 'q1';
    await ask();
    inputAnswer = 'q2';
    await ask();
    assert.strictEqual(sent(0).length, sent(1).length, 'second request is not longer than the first');
    assert.ok(!sent(1).some((m) => m.content === 'q1'));
  });

  await t('memory ON: later requests include earlier exchanges; start of the request is byte-identical (cacheable)', async () => {
    settings.conversationMemory = true;
    await commands['prompttocode.clearMemory']();
    editor = makeEditor('');
    inputAnswer = 'make a page';
    handler = reply(HTML_V1);
    await ask();
    editor = makeEditor('');
    inputAnswer = 'make a footer';
    handler = reply('<footer/>');
    await ask();
    const a = sent(0), b = sent(1);
    assert.strictEqual(a[0].role, 'system');
    assert.deepStrictEqual(b.slice(0, a.length - 1), a.slice(0, a.length - 1), 'system + examples identical');
    assert.strictEqual(b.length, a.length + 2, 'one more exchange (user + assistant)');
    assert.deepStrictEqual(b.slice(0, a.length), a, 'whole first request is a prefix of the second');
    assert.strictEqual(b[a.length].content, HTML_V1, 'assistant reply of turn 1 is remembered');
    assert.ok(/^Command \(python\): make a footer$/.test(b[b.length - 1].content), b[b.length - 1].content);
    assert.ok(/ongoing conversation/.test(a[0].content));
  });

  await t('memory ON: re-selecting the assistant reply (even re-indented) is NOT sent again', async () => {
    await commands['prompttocode.clearMemory']();
    editor = makeEditor('');
    inputAnswer = 'html page';
    handler = reply(HTML_V1);
    await ask();
    // user inserted into an indented spot; the doc now has the reply indented by 4
    const indented = HTML_V1.split('\n').map((l) => '    ' + l).join('\n');
    editor = makeEditor(indented, [0, 0, 2, indented.split('\n')[2].length]);
    inputAnswer = 'make it fancier';
    handler = reply(HTML_V2);
    await ask();
    const u = sent(1)[sent(1).length - 1].content;
    assert.strictEqual(u, 'Rewrite (python): make it fancier\n\nCode: (unchanged from your previous reply)');
    assert.ok(!JSON.stringify(sent(1)).includes('v1</body>') || sent(1).filter((m) => m.content.includes('v1</body>')).length === 1,
      'the code appears once (as the earlier assistant reply), not twice');
    assert.ok(/<body>v2 fancy/.test(editor.text.replace(/^ +/gm, '')));
    // the stored user message is the compact one, so the next prefix stays stable
    editor = makeEditor('x');
    inputAnswer = 'again';
    handler = reply('z');
    await ask();
    assert.ok(sent(2).some((m) => m.content === u), 'compact form is what history keeps');
  });

  await t('memory ON: code that was edited since is sent in full', async () => {
    await commands['prompttocode.clearMemory']();
    editor = makeEditor('');
    inputAnswer = 'html page';
    handler = reply(HTML_V1);
    await ask();
    const edited = HTML_V1.replace('v1', 'v1 EDITED');
    editor = makeEditor(edited, [0, 0, 2, 7]);
    inputAnswer = 'fancier';
    handler = reply('x');
    await ask();
    const u = sent(1)[sent(1).length - 1].content;
    assert.strictEqual(u, 'Rewrite (python): fancier\n\nCode:\n' + edited);
  });

  await t('memory ON: failed or empty requests are not remembered', async () => {
    await commands['prompttocode.clearMemory']();
    handler = (req, res) => { res.statusCode = 500; res.end('boom'); };
    editor = makeEditor('');
    inputAnswer = 'bad one';
    await ask();
    handler = reply('ok = 1');
    inputAnswer = 'good one';
    await ask();
    assert.ok(!JSON.stringify(sent(1)).includes('bad one'));
  });

  await t('Clear Memory forgets everything and says how much', async () => {
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'one';
    await ask();
    await commands['prompttocode.clearMemory']();
    assert.ok(/cleared \(\d+ exchange/.test(log.infos[log.infos.length - 1]), log.infos.join('|'));
    inputAnswer = 'two';
    await ask();
    assert.ok(!sent(requests.length - 1).some((m) => m.content.includes('one') && m.role === 'user' && /Command \(python\): one/.test(m.content)));
  });

  await t('memory ON: over the context limit -> middle dropped, start + latest kept, pairs intact, prefix stable until the next trim', async () => {
    await commands['prompttocode.clearMemory']();
    settings.memoryContextTokens = 6000; // limit = 4800 estimated tokens, examples alone are ~1400
    const big = 'x'.repeat(1400);
    editor = makeEditor('');
    handler = reply('r = 1');
    const lens = [];
    for (let i = 0; i < 14; i++) {
      inputAnswer = 'req' + String(i).padStart(2, '0') + ' ' + big;
      await ask();
      lens.push(sent(i).length);
    }
    const last = sent(13);
    const users = last.filter((m) => m.role === 'user' && /req\d\d/.test(m.content)).map((m) => m.content.match(/req\d\d/)[0]);
    assert.strictEqual(users[0], 'req00', 'oldest exchange kept');
    assert.strictEqual(users[users.length - 1], 'req13', 'current request kept');
    assert.ok(users.includes('req12'), 'newest exchange kept');
    assert.ok(users.length < 14, 'something was dropped: ' + users.join(','));
    assert.ok(!users.includes('req06') || !users.includes('req07') , 'a gap exists in the middle');
    for (let i = 1; i < last.length; i++) assert.notStrictEqual(last[i].role, last[i - 1].role === 'user' ? 'user' : 'assistant', 'roles alternate at ' + i);
    assert.ok(Math.max(...lens) < 14 * 2 + 20, 'request size is bounded');
    // between two trims the prefix does not change
    const grew = lens.findIndex((n, i) => i > 0 && n <= lens[i - 1]);
    assert.ok(grew > 0, 'a trim happened at some point');
    for (let i = grew + 1; i < 14; i++) {
      const prev = sent(i - 1), cur = sent(i);
      if (cur.length === prev.length + 2) assert.deepStrictEqual(cur.slice(0, prev.length), prev, 'prefix stable at request ' + i);
    }
    assert.ok(status.messages.some((m) => /dropped \d+ exchange/.test(m)), 'user is told about the trim: ' + status.messages.join('|'));
    settings.memoryContextTokens = 32000;
  });

  await t('Toggle Conversation Memory flips the setting', async () => {
    settings.conversationMemory = false;
    await commands['prompttocode.toggleMemory']();
    assert.strictEqual(settings.conversationMemory, true);
    await commands['prompttocode.toggleMemory']();
    assert.strictEqual(settings.conversationMemory, false);
  });

  settings.conversationMemory = false;
  await commands['prompttocode.clearMemory']();

  // ---------- context indicator ----------
  const withUsage = (content, usage) => sse([delta({ content }), { choices: [], usage }]);
  const memItem = () => itemFor('prompttocode.memoryMenu');

  await t('indicator is hidden while memory is off', async () => {
    settings.conversationMemory = false;
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(!memItem().shown);
  });

  await t('indicator: real usage from the stream, with cache share; request asks for usage', async () => {
    settings.conversationMemory = true;
    await commands['prompttocode.clearMemory']();
    assert.ok(/^\$\(comment-discussion\) ~/.test(memItem().text), 'estimate (~) before any usage: ' + memItem().text);
    handler = withUsage('x = 1', { prompt_tokens: 2000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 1800 } });
    editor = makeEditor('');
    inputAnswer = 'one';
    await ask();
    assert.deepStrictEqual(requests[0].body.stream_options, { include_usage: true });
    assert.ok(memItem().shown);
    assert.ok(/ 2(\.0)?k \/ 32k · 90% cached$/.test(memItem().text.replace('$(comment-discussion)', '')) || /2\.0k \/ 32k · 90% cached/.test(memItem().text), memItem().text);
    assert.ok(!/~/.test(memItem().text), 'real numbers carry no ~');
    assert.ok(/1 exchange/.test(memItem().tooltip) && /90%/.test(memItem().tooltip));
    assert.strictEqual(memItem().backgroundColor, undefined, 'no warning at ~6%');
  });

  await t('indicator: DeepSeek-style cache field understood; warning color near the limit', async () => {
    settings.memoryContextTokens = 10000;
    handler = withUsage('y = 2', { prompt_tokens: 7600, completion_tokens: 5, prompt_cache_hit_tokens: 7600 });
    editor = makeEditor('');
    inputAnswer = 'two';
    await ask();
    assert.ok(/100% cached/.test(memItem().text), memItem().text);
    assert.ok(memItem().backgroundColor && /warning/.test(memItem().backgroundColor.id), 'warning at >= 70%');
    settings.memoryContextTokens = 32000;
  });

  await t('indicator: server that reports usage but not cache -> no "cached" claim', async () => {
    handler = withUsage('z = 3', { prompt_tokens: 3000, completion_tokens: 5 });
    editor = makeEditor('');
    inputAnswer = 'three';
    await ask();
    assert.ok(!/cached/.test(memItem().text), memItem().text);
    assert.ok(/does not report cached/.test(memItem().tooltip));
  });

  await t('indicator: server that reports no usage at all -> estimate with ~', async () => {
    handler = sse([delta({ content: 'w = 4' })]);
    editor = makeEditor('');
    inputAnswer = 'four';
    await ask();
    assert.ok(/comment-discussion\) ~/.test(memItem().text), memItem().text);
  });

  await t('Clear Memory resets the indicator to the estimate', async () => {
    handler = withUsage('a', { prompt_tokens: 3000, completion_tokens: 1 });
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(!/~/.test(memItem().text));
    await commands['prompttocode.clearMemory']();
    assert.ok(/~/.test(memItem().text) && /1 exchange|0 exchange/.test(memItem().tooltip));
  });

  await t('showMemoryStatus=false hides it even with memory on', async () => {
    settings.showMemoryStatus = false;
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    settings.showMemoryStatus = true;
    assert.ok(!memItem().shown);
  });

  await t('server that rejects stream_options: retried once without it, remembered for next time', async () => {
    let n = 0;
    handler = (req, res) => {
      const b = requests[requests.length - 1].body;
      if (b.stream_options) { res.statusCode = 400; return res.end('{"error":"Unknown parameter: stream_options"}'); }
      n++;
      reply('ok = 1')(req, res);
    };
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(editor.text, 'ok = 1');
    assert.strictEqual(requests.length, 2);
    assert.ok(!('stream_options' in requests[1].body));
    inputAnswer = 'q2';
    await ask();
    assert.strictEqual(requests.length, 3, 'no second failed attempt');
    assert.ok(!('stream_options' in requests[2].body));
    assert.strictEqual(n, 2);
  });

  await t('an unrelated 400 is NOT retried and its message is shown', async () => {
    // new endpoint so the "refused stream_options" memory from the test above doesn't hide the check
    settings.apiBase = base.replace('127.0.0.1', 'localhost');
    handler = (req, res) => { res.statusCode = 400; res.end('model not found'); };
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await ask();
    settings.apiBase = base;
    assert.strictEqual(requests.length, 1);
    assert.ok(/400 model not found/.test(log.errors[0]), log.errors[0]);
  });

  await t('Memory Menu: clear, set context size (validated), turn off', async () => {
    quickAnswer = (items) => items.find((i) => i.id === 'size');
    inputAnswer = (o) => { assert.ok(o.validateInput('12')); assert.ok(o.validateInput('abc')); assert.strictEqual(o.validateInput('64000'), undefined); return '64000'; };
    await commands['prompttocode.memoryMenu']();
    assert.strictEqual(settings.memoryContextTokens, 64000);
    settings.memoryContextTokens = 32000;
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    quickAnswer = (items) => items.find((i) => i.id === 'clear');
    await commands['prompttocode.memoryMenu']();
    assert.ok(/cleared \(/.test(log.infos[log.infos.length - 1]));
    quickAnswer = (items) => items.find((i) => i.id === 'off');
    await commands['prompttocode.memoryMenu']();
    assert.strictEqual(settings.conversationMemory, false);
    assert.ok(!memItem().shown, 'hidden once memory is off');
    quickAnswer = undefined;
    settings.conversationMemory = false;
  });


  // ---------- strong model (Ctrl+Shift+I) ----------
  await t('strong: unset model -> notice with Open Setting button, no request, no silent fallback', async () => {
    settings.strongModel = '';
    warnAnswer = (btns) => btns[0];
    handler = reply('x');
    editor = makeEditor('keep');
    inputAnswer = 'q';
    await askStrong();
    assert.strictEqual(requests.length, 0);
    assert.strictEqual(log.inputs.length, 0, 'no box opens');
    assert.ok(/strongModel/.test(log.warnings[0]), log.warnings[0]);
    assert.strictEqual(log.opened, 'prompttocode.strongModel');
    assert.strictEqual(editor.text, 'keep');
    warnAnswer = undefined;
  });

  await t('strong: uses strongModel and its own effort; fast keeps its own', async () => {
    settings.strongModel = 'big-model';
    settings.strongReasoningEffort = 'high';
    settings.reasoningEffort = 'minimal';
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await askStrong();
    assert.strictEqual(requests[0].body.model, 'big-model');
    assert.strictEqual(requests[0].body.reasoning_effort, 'high');
    requests = [];
    editor = makeEditor('');
    await ask();
    assert.strictEqual(requests[0].body.model, 'test-model');
    assert.strictEqual(requests[0].body.reasoning_effort, 'minimal');
    settings.strongReasoningEffort = '';
    settings.reasoningEffort = '';
  });

  await t('strong: empty strongReasoningEffort sends none, even if the fast one is set', async () => {
    settings.reasoningEffort = 'low';
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await askStrong();
    assert.strictEqual(requests[0].body.reasoning_effort, undefined);
    assert.strictEqual(requests[0].body.reasoning, undefined);
    settings.reasoningEffort = '';
  });

  await t('boxes show which model is active', async () => {
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    await askStrong();
    assert.ok(/test-model/.test(log.inputs[0].title) && !/Strong/.test(log.inputs[0].title), log.inputs[0].title);
    assert.ok(/Strong/.test(log.inputs[1].title) && /big-model/.test(log.inputs[1].title), log.inputs[1].title);
  });

  await t('strong, memory ON: one shared conversation across both models', async () => {
    settings.conversationMemory = true;
    commands['prompttocode.clearMemory']();
    editor = makeEditor('def f():\n    pass', [0, 0, 1, 8]);
    inputAnswer = 'add a docstring';
    handler = reply('def f():\n    "\"\"Doc.\"\"\"\n    pass');
    await ask();
    inputAnswer = 'longer';
    handler = reply('def f():\n    "\"\"A longer docstring.\"\"\"\n    pass');
    editor = makeEditor(editor.text, [0, 0, 2, 8]);
    await askStrong();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(requests[1].body.model, 'big-model');
    const sent = JSON.stringify(requests[1].body.messages);
    assert.ok(/add a docstring/.test(sent), 'strong request sees the fast request');
    assert.ok(/Doc\./.test(sent), 'and the fast reply');
    settings.conversationMemory = false;
    commands['prompttocode.clearMemory']();
  });

  await t('strong: reasoning-budget error names the strong setting', async () => {
    handler = sse([delta({ reasoning: 'hmm' })]);
    editor = makeEditor('');
    inputAnswer = 'q';
    await askStrong();
    assert.ok(/strongReasoningEffort/.test(log.errors[0]), log.errors[0]);
  });


  await t('Set Strong Reasoning Effort: pick from list writes the strong setting only', async () => {
    settings.reasoningEffort = 'low';
    settings.strongReasoningEffort = '';
    quickAnswer = (items) => items.find((i) => i.value === 'high');
    await commands['prompttocode.setStrongReasoningEffort']();
    assert.strictEqual(settings.strongReasoningEffort, 'high');
    assert.strictEqual(settings.reasoningEffort, 'low', 'fast setting untouched');
    assert.ok(/^Strong reasoning effort \(now model default/.test(log.pickTitle), log.pickTitle);
    quickAnswer = (items) => items.find((i) => i.value === '');
    await commands['prompttocode.setStrongReasoningEffort']();
    assert.strictEqual(settings.strongReasoningEffort, '');
    quickAnswer = undefined;
    settings.reasoningEffort = '';
  });

  if (process.argv.includes('--timeout')) {
    await t('hung server -> times out with a clear message', async () => {
      settings.timeoutSeconds = 5;
      handler = () => {}; // never answers
      editor = makeEditor('keep');
      inputAnswer = 'q';
      await ask();
      assert.ok(/timed out/i.test(log.errors[0]), log.errors[0]);
    });
  }

  console.log(`\n${pass} checks passed`);
  server.closeAllConnections?.();
  server.close();
});
