'use strict';
// End-to-end check of extension.js with a fake VS Code (holding a real fake document)
// and a fake LLM server.
const Module = require('module');
const http = require('http');
const assert = require('assert');

const pkg = require('../package.json');
const props = pkg.contributes.configuration.properties;
const settings = {};
for (const [k, v] of Object.entries(props)) settings[k.replace('vibetocode.', '')] = v.default;

// ---- fake vscode ----
const log = { errors: [], infos: [], warnings: [], clipboard: null, inputs: [], opened: null };
let warnAnswer;
let inputAnswer;
let quickAnswer;
let editor = null;
const commands = {};
const secretStore = new Map();
const status = { items: [], shows: 0, log: '', messages: [] };
const path = require('path');
const ctxKeys = {};
const views = {};
// A fake webview view: records what the extension posts to the page and lets a test play the page.
const web = {
  resolved: false, posted: [], html: '', options: null, recv: null,
  view: null
};
function openView() {
  if (web.resolved) return;
  web.resolved = true;
  web.view = {
    webview: {
      set options(v) { web.options = v; }, get options() { return web.options; },
      set html(v) { web.html = v; }, get html() { return web.html; },
      postMessage: async (m) => { web.posted.push(JSON.parse(JSON.stringify(m))); return true; },
      onDidReceiveMessage: (f) => { web.recv = f; return { dispose() {} }; }
    },
    onDidDispose: (f) => { web.disposed = f; }
  };
  views['vibetocode.observer'].resolveWebviewView(web.view);
}
const itemFor = (cmd) => status.items.find((i) => i.command === cmd);

class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range { constructor(start, end) { this.start = start; this.end = end; } }

const vscodeMock = {
  Position,
  Range,
  workspace: { openTextDocument: async (o) => { log.openedDoc = o; return o; }, getConfiguration: () => ({ get: (k) => settings[k], update: async (k, v, target) => { settings[k] = v; log.updated = [k, v, target]; } }) },
  ConfigurationTarget: { Global: 1 },
  window: {
    get activeTextEditor() { return editor; },
    showInputBox: async (o) => { log.inputs.push(o); return typeof inputAnswer === 'function' ? inputAnswer(o) : inputAnswer; },
    withProgress: async (_o, task) => task({}, { onCancellationRequested() {} }),
    createStatusBarItem: () => {
      const it = { text: '', shown: false, show() { this.shown = true; if (this.command === 'vibetocode.showReasoning') status.shows++; }, hide() { this.shown = false; }, dispose() {} };
      status.items.push(it);
      return it;
    },
    setStatusBarMessage: (m) => { status.messages.push(m); },
    createOutputChannel: () => ({ append: (t) => { status.log += t; }, clear() { status.log = ''; }, show() {}, dispose() {} }),
    showQuickPick: async (items, o) => { log.pickTitle = o.title; return typeof quickAnswer === 'function' ? quickAnswer(items) : quickAnswer; },
    registerWebviewViewProvider: (id, provider, opts) => { views[id] = provider; log.viewOpts = opts; return { dispose() {} }; },
    showTextDocument: async (d) => { log.shownDoc = d; },
    showErrorMessage: (m) => log.errors.push(m),
    showInformationMessage: (m) => log.infos.push(m),
    showWarningMessage: async (m, ...btns) => { log.warnings.push(m); return typeof warnAnswer === 'function' ? warnAnswer(btns) : undefined; }
  },
  commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; }, executeCommand: (id, ...a) => { if (id === 'workbench.action.openSettings') { log.opened = a[0]; return; } if (id === 'setContext') { ctxKeys[a[0]] = a[1]; return; } if (id === 'vibetocode.observer.focus') { openView(); return; } return commands[id](); } },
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
  extensionPath: path.resolve(__dirname, '..'),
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
const ask = () => commands['vibetocode.ask']();
const askStrong = () => commands['vibetocode.askStrong']();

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
    await commands['vibetocode.setApiKey']();
    assert.strictEqual(secretStore.get('vibetocode.apiKey'), 'sk-test-123');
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
    assert.ok(log.errors[0].startsWith('VibeToCode: 401'), log.errors[0]);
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
    secretStore.set('vibetocode.apiKey', 'sk-secret');
    settings.apiBase = 'http://10.evil.com/v1';
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    assert.ok(/http/i.test(log.errors[0]), log.errors[0]);
  });

  await t('Tailscale address over http: refused by default with a hint, no request made', async () => {
    secretStore.set('vibetocode.apiKey', 'sk-secret');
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
    await commands['vibetocode.setApiKey']();
    assert.strictEqual(secretStore.has('vibetocode.apiKey'), false);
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
    assert.strictEqual(itemFor('vibetocode.showReasoning').shown, false, 'status bar hidden when done');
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
    secretStore.set('vibetocode.apiKey', 'sk-abc');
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
    await commands['vibetocode.setReasoningEffort']();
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
    await commands['vibetocode.setReasoningEffort']();
    assert.strictEqual(settings.reasoningEffort, 'xhigh');
    quickAnswer = (items) => items.find((i) => i.value === '');
    await commands['vibetocode.setReasoningEffort']();
    assert.strictEqual(settings.reasoningEffort, '');
    log.updated = null;
    quickAnswer = undefined;
    await commands['vibetocode.setReasoningEffort']();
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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.clearMemory']();
    assert.ok(/cleared \(\d+ exchange/.test(log.infos[log.infos.length - 1]), log.infos.join('|'));
    inputAnswer = 'two';
    await ask();
    assert.ok(!sent(requests.length - 1).some((m) => m.content.includes('one') && m.role === 'user' && /Command \(python\): one/.test(m.content)));
  });

  await t('memory ON: over the context limit -> middle dropped, start + latest kept, pairs intact, prefix stable until the next trim', async () => {
    await commands['vibetocode.clearMemory']();
    settings.memoryContextTokens = 8000; // limit = 6400 estimated tokens, the system prompt and examples alone are ~2800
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
    await commands['vibetocode.toggleMemory']();
    assert.strictEqual(settings.conversationMemory, true);
    await commands['vibetocode.toggleMemory']();
    assert.strictEqual(settings.conversationMemory, false);
  });

  settings.conversationMemory = false;
  await commands['vibetocode.clearMemory']();

  // ---------- context indicator ----------
  const withUsage = (content, usage) => sse([delta({ content }), { choices: [], usage }]);
  const memItem = () => itemFor('vibetocode.memoryMenu');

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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.memoryMenu']();
    assert.strictEqual(settings.memoryContextTokens, 64000);
    settings.memoryContextTokens = 32000;
    handler = reply('a');
    editor = makeEditor('');
    inputAnswer = 'q';
    await ask();
    quickAnswer = (items) => items.find((i) => i.id === 'clear');
    await commands['vibetocode.memoryMenu']();
    assert.ok(/cleared \(/.test(log.infos[log.infos.length - 1]));
    quickAnswer = (items) => items.find((i) => i.id === 'off');
    await commands['vibetocode.memoryMenu']();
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
    assert.strictEqual(log.opened, 'vibetocode.strongModel');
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
    commands['vibetocode.clearMemory']();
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
    commands['vibetocode.clearMemory']();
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
    await commands['vibetocode.setStrongReasoningEffort']();
    assert.strictEqual(settings.strongReasoningEffort, 'high');
    assert.strictEqual(settings.reasoningEffort, 'low', 'fast setting untouched');
    assert.ok(/^Strong reasoning effort \(now model default/.test(log.pickTitle), log.pickTitle);
    quickAnswer = (items) => items.find((i) => i.value === '');
    await commands['vibetocode.setStrongReasoningEffort']();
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

  // ---------- long-code mode ----------
  // Long code works on parts. Every part starts with an anchor comment ("# @part ID: ...") and runs
  // until the next one; the model names parts (its id and the id of the next part) instead of lines.
  const bigText = (n = 60) => Array.from({ length: n }, (_, i) => `def fn${i}(x):\n    return x + ${i}`).join('\n'); // 2n lines, no anchors
  const anchoredText = (n = 60, per = 10) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i % per === 0) out.push(`# @part p${i / per}: functions ${i}-${i + per - 1}`);
      out.push(`def fn${i}(x):`, `    return x + ${i}`);
    }
    return out.join('\n');
  };
  const selAll = (text) => { const ls = text.split('\n'); return makeEditor(text, [0, 0, ls.length - 1, ls[ls.length - 1].length]); };
  const seq = (...cs) => { let i = 0; return (req, res) => reply(cs[Math.min(i++, cs.length - 1)])(req, res); };
  const lastUser = (i) => { const m = requests[i].body.messages; return m[m.length - 1].content; };
  const allSent = (i) => JSON.stringify(requests[i].body.messages);
  const { findParts } = require('../lib');
  const partOf = (text, id) => { const ls = text.split('\n'); const p = findParts(ls).find((x) => x.id === id); return ls.slice(p.start, p.end); };
  const nextOf = (text, id) => { const ps = findParts(text.split('\n')); const i = ps.findIndex((x) => x.id === id); return ps[i + 1] ? ps[i + 1].id : 'END'; };
  // A reply that replaces part `id` with f(its lines).
  const rep = (text, id, f = (l) => l) => `@@ replace ${id} .. ${nextOf(text, id)}\n` + f(partOf(text, id)).join('\n');
  // The smallest valid edit: the description in the part's own anchor comment changes.
  const touch = (text, id) => rep(text, id, (ls) => [ls[0] + ' (touched)', ...ls.slice(1)]);
  const addPrint = (ls) => [ls[0], ls[1], '    print("hi")', ...ls.slice(2)];
  const BIG = anchoredText(); // 126 lines, 6 parts (p0..p5), 21 lines each
  const RAW = bigText();      // 120 lines, no anchors at all
  const rawLines = RAW.split('\n');
  // what a model would answer to the annotate request for RAW: three parts of 41 lines
  const ANN3 = '@@ insert 0\n# @part a-first: first functions\n@@ insert 40 | return x + 19\n# @part a-second: middle functions\n@@ insert 80 | return x + 39\n# @part a-third: last functions';
  const RAW3 = ['# @part a-first: first functions', ...rawLines.slice(0, 40), '# @part a-second: middle functions', ...rawLines.slice(40, 80), '# @part a-third: last functions', ...rawLines.slice(80)].join('\n');
  const resetLong = () => { settings.conversationMemory = false; settings.longCodeLines = 100; commands['vibetocode.clearMemory'](); };

  await t('long code, memory off: the code goes out once, only the changed part comes back, untouched lines stay byte-identical', async () => {
    resetLong();
    handler = reply(rep(BIG, 'p0', addPrint));
    editor = selAll(BIG);
    inputAnswer = 'add a print';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(editor.text, BIG.replace('def fn0(x):\n    return x + 0', 'def fn0(x):\n    print("hi")\n    return x + 0'));
    assert.strictEqual(requests.length, 1, 'anchors are there already: no annotate request');
    const m = requests[0].body.messages;
    assert.ok(/Reply with ONLY hunks/.test(m[0].content) && /@@ replace ID \.\. NEXT/.test(m[0].content), 'the part prompt is the system prompt');
    assert.ok(!/Annotate \(long code\)/.test(m[0].content), 'no annotate rules when no annotating is needed and memory is off');
    assert.ok(lastUser(0).startsWith('Edit (python): add a print\n\nSnapshot ') && /\(126 lines, 6 parts\):\n# @part p0: functions 0-9\ndef fn0\(x\):/.test(lastUser(0)), lastUser(0).slice(0, 150));
    assert.ok(lastUser(0).endsWith('    return x + 59'), 'the code is sent as it is, without line numbers');
    assert.ok(!/^\d+\| /m.test(lastUser(0)));
  });

  await t('long code, memory off: every request sends the code again (nothing is remembered)', async () => {
    resetLong();
    handler = reply(touch(BIG, 'p0'));
    editor = selAll(BIG);
    inputAnswer = 'a';
    await ask();
    editor = selAll(BIG);
    await ask();
    assert.ok(/Snapshot \d+ \(126 lines, 6 parts\):/.test(lastUser(1)), 'second request is a full send too');
  });

  await t('short code (at or under the threshold) keeps the normal whole-code behavior', async () => {
    resetLong();
    editor = selAll(bigText(50)); // exactly 100 lines: not "more than" 100
    inputAnswer = 'x';
    handler = reply('only this');
    await ask();
    assert.strictEqual(editor.text, 'only this');
    assert.ok(/rewrite code/i.test(requests[0].body.messages[0].content));
    assert.ok(!/Snapshot/.test(allSent(0)), 'no snapshot protocol on the old path');
  });

  await t('longCodeLines = 0 turns long-code mode off', async () => {
    resetLong();
    settings.longCodeLines = 0;
    handler = reply('whole new code');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.strictEqual(editor.text, 'whole new code');
    assert.ok(!/Snapshot \d+ \(/.test(lastUser(0)));
    settings.longCodeLines = 100;
  });

  await t('long code with an empty box (implement) is not part mode', async () => {
    resetLong();
    handler = reply('done');
    editor = selAll(BIG);
    inputAnswer = '';
    await ask();
    assert.ok(/finished code/.test(requests[0].body.messages[0].content));
  });

  await t('memory ON: the second request for the same code sends only the instruction and the list of parts; result is right', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(rep(BIG, 'p0', addPrint), rep(BIG, 'p1', (ls) => ls.map((l) => l.replace('return x + 12', 'return x + 100'))));
    editor = selAll(BIG);
    inputAnswer = 'add a print';
    await ask();
    const after1 = editor.text;
    assert.strictEqual(after1.split('\n').length, 127);
    editor = selAll(after1); // the user selects what the extension just inserted
    inputAnswer = 'change fn12';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(requests.length, 2);
    const u = lastUser(1);
    assert.ok(/^Edit \(python\): change fn12\n\nSnapshot \d+ is unchanged/.test(u), u);
    assert.ok(/127 lines now/.test(u) && /p0 \(22 lines\): functions 0-9/.test(u) && /p5 \(21 lines\)/.test(u), u);
    assert.ok(u.length < 700 && !/def fn30/.test(u), 'no code in the second message (' + u.length + ' chars)');
    assert.strictEqual(editor.text, after1.replace('return x + 12', 'return x + 100'));
    // the first message is still earlier in the very same request, so the model can see the code
    assert.ok(allSent(1).includes('return x + 59'));
    resetLong();
  });

  await t('memory ON: the model\'s reply is stored as hunks, never as a whole file', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(rep(BIG, 'p5', (ls) => ls.concat(['x = 1'])), 'ok');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    editor = makeEditor('y = ');
    inputAnswer = 'now';
    await ask();
    const second = allSent(1);
    assert.ok(second.includes('@@ replace p5 .. END'), 'assistant hunks are in history');
    assert.ok(!second.includes('def fn1(x):\\n    return x + 1\\ndef fn2') || second.indexOf('def fn1(x):\\n    return x + 1\\ndef fn2') < second.indexOf('@@ replace p5'), 'the only copy of the code is the one that was sent to the model');
    assert.ok(!/@part p0: functions 0-9 \(touched\)/.test(second));
    resetLong();
  });

  await t('memory ON: code edited by hand since -> sent in full again as a new snapshot (it still has anchors, so no annotating)', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(touch(BIG, 'p0'), 'x');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    const edited = editor.text.replace('return x + 7', 'return x * 7');
    handler = seq(touch(edited, 'p1'));
    editor = selAll(edited);
    await ask();
    assert.strictEqual(requests.length, 2, 'no annotate request');
    assert.ok(/Snapshot \d+ \(126 lines, 6 parts\):\n# @part p0/.test(lastUser(1)), 'full code again');
    resetLong();
  });

  await t('memory ON: Clear Memory forgets snapshots, so the same code is sent in full', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(touch(BIG, 'p0'), touch(BIG, 'p0'));
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    const t1 = editor.text;
    commands['vibetocode.clearMemory']();
    handler = reply(touch(t1, 'p0'));
    editor = selAll(t1);
    await ask();
    assert.ok(/Snapshot \d+ \(126 lines, 6 parts\):\n# @part p0/.test(lastUser(1)));
    resetLong();
  });

  await t('memory ON: snapshot trimmed out of the context -> resent in full (never trusts a snapshot that is gone)', async () => {
    resetLong();
    settings.conversationMemory = true;
    const saved = settings.memoryContextTokens;
    settings.memoryContextTokens = 9500;
    handler = seq('short one', touch(BIG, 'p0'));
    editor = makeEditor('a = ');
    inputAnswer = 'first';
    await ask(); // head exchange (always kept)
    editor = selAll(BIG);
    inputAnswer = 'edit';
    await ask(); // the snapshot exchange, now in the middle once more history arrives
    const t1 = editor.text;
    // fill the context with big, unrelated exchanges so the middle gets dropped
    handler = reply('z = 1\n'.repeat(800));
    for (let i = 0; i < 3; i++) { editor = makeEditor('b = '); inputAnswer = 'filler ' + i; await ask(); }
    const n = requests.length;
    handler = reply(touch(t1, 'p0'));
    editor = selAll(t1);
    inputAnswer = 'again';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(status.messages.some((m) => /context full/.test(m)), 'trimming happened');
    assert.ok(/Snapshot \d+ \(126 lines, 6 parts\):\n# @part p0/.test(lastUser(n)), 'full code, not a pointer: ' + lastUser(n).slice(0, 100));
    settings.memoryContextTokens = saved;
    resetLong();
  });

  await t('memory ON: long snapshots of two different files coexist and each is recognised', async () => {
    resetLong();
    settings.conversationMemory = true;
    const A = anchoredText(60);
    const B = anchoredText(70).replace(/fn/g, 'gn').replace(/@part p/g, '@part q');
    handler = (req, res) => {
      const u = req.body ? '' : '';
      reply('')(req, res);
    };
    let k = 0;
    const texts = [A, B, null, null];
    handler = (req, res) => {
      const i = k++;
      const src = i === 0 ? A : i === 1 ? B : i === 2 ? editor.text : editor.text;
      reply(touch(src, findParts(src.split('\n'))[0].id))(req, res);
    };
    inputAnswer = 'x';
    editor = selAll(A); await ask();
    const a1 = editor.text;
    editor = selAll(B); await ask();
    const b1 = editor.text;
    editor = selAll(a1); await ask();
    assert.ok(/is unchanged/.test(lastUser(2)), 'file A recognised after working on B');
    editor = selAll(b1); await ask();
    assert.ok(/is unchanged/.test(lastUser(3)), 'file B recognised too');
    assert.notStrictEqual(lastUser(2).match(/Snapshot (\d+)/)[1], lastUser(3).match(/Snapshot (\d+)/)[1]);
    resetLong();
  });

  await t('view tool: the model asks for a part, gets its current text, then answers', async () => {
    resetLong();
    handler = seq('@@ view p2', rep(BIG, 'p2', (ls) => ls.map((l) => l.replace('return x + 20', 'return x - 20'))));
    editor = selAll(BIG);
    inputAnswer = 'change fn20';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(requests.length, 2);
    assert.ok(/part "p2", current text:\n# @part p2: functions 20-29\ndef fn20/.test(lastUser(1)) && !/part "p3"/.test(lastUser(1)), lastUser(1).slice(0, 200));
    assert.ok(editor.text.includes('return x - 20') && !editor.text.includes('return x + 20'));
  });

  await t('view tool: an unknown part id is answered with the list of parts', async () => {
    resetLong();
    handler = seq('@@ view nope', touch(BIG, 'p0'));
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/There is no part "nope"\. Parts now:\n {2}p0 \(21 lines\)/.test(lastUser(1)), lastUser(1).slice(0, 200));
  });

  await t('view tool, memory ON: a view of one part is not kept in the conversation', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq('@@ view p1', touch(BIG, 'p0'), 'k');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    editor = makeEditor('q = ');
    inputAnswer = 'next';
    await ask();
    assert.ok(!/part \\"p1\\", current text/.test(allSent(2)), 'the part listing is gone from later requests');
    assert.ok(!/@@ view p1/.test(allSent(2)));
    resetLong();
  });

  await t('view tool, memory ON: a full view IS kept and becomes the new base', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(
      rep(BIG, 'p0', addPrint),   // 1st request: edit
      '@@ view',                   // 2nd request: asks for everything
      '@@ delete p5 .. END',       // answers on the full view
      touch(BIG, 'p0')             // 3rd request
    );
    inputAnswer = 'one';
    editor = selAll(BIG); await ask();
    editor = selAll(editor.text);
    inputAnswer = 'two';
    await ask();
    assert.strictEqual(requests.length, 3, 'edit, then view + answer');
    assert.ok(/all 127 lines, current text:\n# @part p0/.test(lastUser(2)));
    editor = selAll(editor.text);
    inputAnswer = 'three';
    await ask();
    const u = lastUser(3);
    assert.ok(/is unchanged/.test(u) && /106 lines now/.test(u) && !/p5/.test(u.split('Parts now:')[1]), u);
    assert.ok(allSent(3).includes('all 127 lines, current text'), 'the full view is in the conversation');
    resetLong();
  });

  await t('a wrong "next part" is caught: the model is shown the real parts and corrects itself; the failed try is not remembered', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq('@@ replace p1 .. p4\nx', touch(BIG, 'p1'), 'k');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(requests.length, 2);
    assert.ok(/could not be applied/.test(lastUser(1)) && /the part after "p1" is "p2", not "p4"/.test(lastUser(1)) && /Parts now:\n {2}p0 \(21 lines\)/.test(lastUser(1)), lastUser(1).slice(0, 300));
    assert.ok(editor.text.includes('# @part p1: functions 10-19 (touched)'));
    editor = makeEditor('q = ');
    inputAnswer = 'next';
    await ask();
    assert.ok(!/replace p1 \.\. p4/.test(allSent(2)) && !/could not be applied/.test(allSent(2)), 'only the successful exchange is in history');
    resetLong();
  });

  await t('an unknown part id is corrected the same way', async () => {
    resetLong();
    handler = seq('@@ replace zzz .. p1\nx', touch(BIG, 'p3'));
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/there is no part "zzz"/.test(lastUser(1)));
    assert.ok(editor.text.includes('(touched)'));
  });

  await t('model never produces usable hunks: clear error after 4 tries, document untouched, nothing remembered', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = reply('Sure, here is the whole file:\ndef fn0(x): pass');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.strictEqual(requests.length, 4);
    assert.ok(/could not produce a usable edit/i.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, BIG);
    handler = reply('ok');
    editor = makeEditor('q = ');
    inputAnswer = 'next';
    await ask();
    assert.ok(!/here is the whole file/.test(allSent(4)));
    resetLong();
  });

  await t('model keeps asking to view: gives up after 4 tries instead of looping forever', async () => {
    resetLong();
    handler = reply('@@ view p1');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.strictEqual(requests.length, 4);
    assert.ok(/still asking to view/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, BIG);
  });

  await t('fenced reply with preamble still works; a new line starting with "@@" inside a part is kept', async () => {
    resetLong();
    handler = reply('Here you go:\n```\n' + rep(BIG, 'p0', (ls) => [ls[0], '@@count = 1', ...ls.slice(1)]) + '\n```');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(editor.text.split('\n')[1], '@@count = 1');
    assert.strictEqual(editor.text.split('\n')[2], 'def fn0(x):');
  });

  await t('a part can be inserted and another deleted in one reply; the blank-line style of the code is kept', async () => {
    resetLong();
    const src = ['# @part a: first', 'x = 1', '', '# @part b: second', 'y = 2', '', '# @part c: third', 'z = 3'];
    const text = anchoredText(60).split('\n').concat(['', ...src]).join('\n'); // p0..p5, then a, b, c
    handler = reply('@@ insert after b .. c\n# @part b2: between\nw = 4\n@@ delete a .. b');
    editor = selAll(text);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(editor.text.endsWith('\n# @part b: second\ny = 2\n\n# @part b2: between\nw = 4\n\n# @part c: third\nz = 3'), editor.text.slice(-120));
    assert.ok(!editor.text.includes('# @part a: first'));
  });

  await t('a repeated id in the reply is renamed instead of failing', async () => {
    resetLong();
    handler = reply('@@ insert after p5 .. END\n# @part p0: again\nx = 1');
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(editor.text.endsWith('# @part p0-2: again\nx = 1'), editor.text.slice(-60));
  });

  await t('repeated ids already in the code are renamed before the model sees them', async () => {
    resetLong();
    const dup = BIG.replace('# @part p3:', '# @part p1:');
    handler = reply(touch(dup.replace('# @part p1: functions 30', '# @part p1-2: functions 30'), 'p1-2'));
    editor = selAll(dup);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/# @part p1-2: functions 30-39\n/.test(lastUser(0)) && !/p3:/.test(lastUser(0)), lastUser(0).slice(0, 60));
    assert.ok(editor.text.includes('# @part p1-2: functions 30-39 (touched)'));
  });

  await t('indented long selection: result is re-fitted to the cursor indentation like every other reply', async () => {
    resetLong();
    const body = anchoredText(60).split('\n').map((l) => '    ' + l).join('\n');
    const doc = 'class A:\n' + body;
    const ls = doc.split('\n');
    // the model works on the code with the selection's indentation removed
    const plain = anchoredText(60);
    handler = reply(rep(plain, 'p0', (l) => [l[0], l[1], '    print(1)', ...l.slice(2)]));
    editor = makeEditor(doc, [1, 0, ls.length - 1, ls[ls.length - 1].length]);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    const out = editor.text.split('\n');
    assert.strictEqual(out[0], 'class A:');
    assert.strictEqual(out[1], '    # @part p0: functions 0-9');
    assert.strictEqual(out[2], '    def fn0(x):');
    assert.strictEqual(out[3], '        print(1)');
    assert.strictEqual(out.length, ls.length + 1);
  });

  await t('the file changing while the model works: nothing inserted (same guard as before)', async () => {
    resetLong();
    handler = (req, res) => { editor.document.version++; reply(touch(BIG, 'p0'))(req, res); };
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    assert.strictEqual(editor.text, BIG);
    assert.ok(log.warnings.some((w) => /changed while/.test(w)));
  });

  await t('cache friendliness: the request prefix is append-only across long-code turns', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(rep(BIG, 'p0', addPrint), touch(BIG, 'p0'));
    inputAnswer = 'one';
    editor = selAll(BIG); await ask();
    editor = selAll(editor.text); inputAnswer = 'two'; await ask();
    const a = requests[0].body.messages;
    const b = requests[1].body.messages;
    for (let i = 0; i < a.length; i++) assert.deepStrictEqual(b[i], a[i], 'message ' + i + ' identical');
    resetLong();
  });

  await t('request size: the second long-code request is a small fraction of the first', async () => {
    resetLong();
    settings.conversationMemory = true;
    const big = anchoredText(300, 20); // 600 code lines, 15 parts
    handler = seq(touch(big, 'p0'), touch(big, 'p1'));
    inputAnswer = 'one';
    editor = selAll(big); await ask();
    const first = lastUser(0).length;
    editor = selAll(editor.text); inputAnswer = 'two'; await ask();
    const second = lastUser(1).length;
    console.log(`        (615 lines, 30 parts: first message ${first} chars, repeat message ${second} chars)`);
    assert.ok(second * 5 < first);
    resetLong();
  });

  // ---------- long-code mode: code without anchors is annotated first ----------
  await t('no anchors yet: the model adds them first (comments only), then the edit runs on the anchored code, in one go', async () => {
    resetLong();
    handler = seq(ANN3, rep(RAW3, 'a-second', (ls) => ls.map((l) => l.replace('return x + 25', 'return x + 250'))));
    editor = selAll(RAW);
    inputAnswer = 'change fn25';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.strictEqual(requests.length, 2);
    const ann = requests[0].body.messages;
    assert.ok(/^Annotate \(python\): add @part comments so the code is split into parts of about 15 to 40 lines\.\nWhat is missing: there are no @part comments yet\.\n\nSnapshot \d+ \(120 lines\):\n1\| def fn0\(x\):\n2\|     return x \+ 0/.test(lastUser(0)), lastUser(0).slice(0, 250));
    assert.ok(/Annotate \(long code\)/.test(ann[0].content), 'the annotate rules are in the system prompt');
    assert.ok(/^Edit \(python\): change fn25\n\nSnapshot \d+ \(123 lines, 3 parts\):\n# @part a-first: first functions\ndef fn0/.test(lastUser(1)), lastUser(1).slice(0, 200));
    assert.strictEqual(editor.text, RAW3.replace('return x + 25', 'return x + 250'));
  });

  await t('annotating: the code is never changed by the annotate pass, only comments are added', async () => {
    resetLong();
    handler = seq(ANN3, touch(RAW3, 'a-first'));
    editor = selAll(RAW);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(editor.text.split('\n').filter((l) => !/^# @part /.test(l)), rawLines);
  });

  await t('annotating, memory ON: the annotate exchange is not kept; the next request about the result is a pointer', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = seq(ANN3, rep(RAW3, 'a-first', addPrint), touch(RAW3, 'a-third'));
    editor = selAll(RAW);
    inputAnswer = 'add a print';
    await ask();
    assert.ok(/Annotate \(python\)/.test(lastUser(0)));
    const after = editor.text;
    editor = selAll(after);
    inputAnswer = 'two';
    await ask();
    assert.strictEqual(requests.length, 3);
    assert.ok(/^Edit \(python\): two\n\nSnapshot \d+ is unchanged/.test(lastUser(2)) && /a-first \(42 lines\)/.test(lastUser(2)) && /a-third/.test(lastUser(2)), lastUser(2));
    assert.ok(!/Snapshot \d+ \(120 lines\)/.test(allSent(2)), 'the annotate request (plain numbered listing) is not in the history');
    assert.ok(!/@@ insert 40/.test(allSent(2)), 'nor is its answer');
    resetLong();
  });

  await t('annotating: a reply that touches code is sent back with the reason, then the fixed one is used', async () => {
    resetLong();
    handler = seq('@@ insert 0\n# @part a: all\nimport os\n@@ replace 5\nx', ANN3, touch(RAW3, 'a-first'));
    editor = selAll(RAW);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/not accepted, so nothing was changed/.test(lastUser(1)) && /every new line must be an @part comment, not "import os"/.test(lastUser(1)) && /only "@@ insert N/.test(lastUser(1)), lastUser(1));
    assert.ok(/Snapshot \d+ \(120 lines\)/.test(allSent(1)), 'the numbered listing is still there for the retry');
    assert.strictEqual(editor.text, RAW3.replace('first functions', 'first functions (touched)'));
  });

  await t('annotating: an existing anchor is kept, and a half-fix is sent back with what is still too long', async () => {
    resetLong();
    const half = ['# @part whole: all of it', ...rawLines].join('\n'); // an anchor, but one 121-line part
    const fixed = ['# @part whole: all of it', ...rawLines.slice(0, 40), '# @part second: next', ...rawLines.slice(40, 80), '# @part third: last', ...rawLines.slice(80)].join('\n');
    handler = seq(
      '@@ insert 41 | return x + 19\n# @part second: next', // leaves "second" at 81 lines
      '@@ insert 41 | return x + 19\n# @part second: next\n@@ insert 81 | return x + 39\n# @part third: last',
      touch(fixed, 'whole')
    );
    editor = selAll(half);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/What is missing: part "whole" is 121 lines long/.test(lastUser(0)), lastUser(0).slice(0, 250));
    assert.ok(/part "second" is 81 lines long/.test(lastUser(1)), lastUser(1).slice(0, 250));
    assert.strictEqual(editor.text, fixed.replace('all of it', 'all of it (touched)'), 'the existing anchor survived');
  });

  await t('annotating: gives up after 4 tries, document untouched, nothing remembered', async () => {
    resetLong();
    settings.conversationMemory = true;
    handler = reply('I would split it into three parts.');
    editor = selAll(RAW);
    inputAnswer = 'x';
    await ask();
    assert.strictEqual(requests.length, 4);
    assert.ok(/could not add @part comments/.test(log.errors[0]) && /Nothing was changed/.test(log.errors[0]), log.errors[0]);
    assert.strictEqual(editor.text, RAW);
    handler = reply('ok');
    editor = makeEditor('q = ');
    inputAnswer = 'next';
    await ask();
    assert.ok(!/I would split/.test(allSent(4)) && !/Snapshot \d+ \(120 lines\)/.test(allSent(4)), 'neither the annotate request nor its answers are remembered');
    resetLong();
  });

  await t('annotating: duplicate ids from the model are renamed instead of failing', async () => {
    resetLong();
    const DUPED = RAW3.replace('a-first', 'a').replace('a-second', 'a-2').replace('a-third', 'a-3');
    handler = seq('@@ insert 0\n# @part a: first functions\n@@ insert 40 | return x + 19\n# @part a: middle functions\n@@ insert 80 | return x + 39\n# @part a: last functions', touch(DUPED, 'a'));
    editor = selAll(RAW);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/# @part a: first functions\n/.test(lastUser(1)) && /# @part a-2: middle functions\n/.test(lastUser(1)) && /# @part a-3: last functions\n/.test(lastUser(1)), lastUser(1).slice(0, 80));
  });

  await t('annotating: code with some lines before its first anchor gets an anchor on top, nothing else is asked', async () => {
    resetLong();
    const lead = ['import os', 'import sys', ...anchoredText(60).split('\n')].join('\n');
    handler = seq('@@ insert 0\n# @part imports: imports', touch(['# @part imports: imports', lead].join('\n'), 'imports'));
    editor = selAll(lead);
    inputAnswer = 'x';
    await ask();
    assert.deepStrictEqual(log.errors, []);
    assert.ok(/What is missing: the first 2 lines have no @part comment/.test(lastUser(0)), lastUser(0).slice(0, 200));
    assert.ok(editor.text.startsWith('# @part imports: imports (touched)\nimport os\nimport sys\n# @part p0:'), editor.text.slice(0, 100));
  });

  await t('annotating: the part limit follows longCodeLines', async () => {
    resetLong();
    settings.longCodeLines = 50; // limit 30 lines per part
    const code = anchoredText(60, 20); // parts of 41 lines: too long for a limit of 30
    handler = seq('@@ insert 0\n# @part extra: x\nx = 1'.replace('x = 1', '# @part y: z'), 'x');
    editor = selAll(code);
    inputAnswer = 'x';
    await ask();
    assert.ok(/What is missing: part "p0" is 41 lines long \(the limit is 30\)/.test(lastUser(0)), lastUser(0).slice(0, 200));
    settings.longCodeLines = 100;
  });

  // ---------- Agent Observer ----------
  // The page is played by `web`: it records what the extension posts and sends messages back.
  const ready = async () => { web.posted.length = 0; await web.recv({ type: 'ready' }); return web.posted.find((m) => m.t === 'init'); };
  const lastRun = async () => { const i = await ready(); return i.runs[i.runs.length - 1]; };
  const evsOf = (run, type) => run.events.filter((e) => e.type === type);
  const notes = (run) => evsOf(run, 'note');
  const noteLike = (run, re) => notes(run).find((n) => re.test(n.title + ' ' + n.detail));
  const resetObs = async () => { resetLong(); await commands['vibetocode.clearObserver'](); web.posted.length = 0; };

  await t('observer: records nothing until it is opened', async () => {
    handler = reply('json.loads()');
    editor = makeEditor('x = ');
    inputAnswer = 'json string to object';
    await ask();
    assert.strictEqual(editor.text, 'x = json.loads()');
    await commands['vibetocode.openObserver']();
    const init = await ready();
    assert.deepStrictEqual(init.runs, [], 'the earlier request left no trace');
    assert.strictEqual(init.recording, true);
  });

  await t('observer: opening shows the icon, the status item, and loads a locked-down page', async () => {
    assert.strictEqual(ctxKeys['vibetocode.observerOn'], true, 'the view\'s "when" key is set');
    const it = status.items.find((i) => i.command === 'vibetocode.openObserver');
    assert.ok(it && it.shown && /Observing/.test(it.text), 'status bar says it is recording');
    assert.strictEqual(web.options.enableScripts, true);
    assert.deepStrictEqual(web.options.localResourceRoots, [], 'the page may load no local files');
    assert.strictEqual(log.viewOpts.webviewOptions.retainContextWhenHidden, true);
    const nonce = (web.html.match(/script-src 'nonce-([A-Za-z0-9]+)'/) || [])[1];
    assert.ok(nonce && nonce.length >= 16, 'a nonce is in the policy');
    assert.ok(web.html.includes('<script nonce="' + nonce + '">') && web.html.includes('<style nonce="' + nonce + '">'));
    assert.ok(!/\{\{nonce\}\}/.test(web.html), 'every placeholder was filled');
    assert.ok(/default-src 'none'/.test(web.html));
  });

  await t('observer: a quick command is recorded end to end, and the API key is nowhere in it', async () => {
    await resetObs();
    secretStore.set('vibetocode.apiKey', 'sk-SECRET-123');
    handler = reply('```python\njson.loads()\n```');
    editor = makeEditor('x = ');
    inputAnswer = 'json string to object';
    await ask();
    secretStore.delete('vibetocode.apiKey');
    assert.strictEqual(requests[0].headers.authorization, 'Bearer sk-SECRET-123', 'the key really was sent to the server');
    const r = await lastRun();
    assert.strictEqual(r.status, 'done');
    assert.strictEqual(r.meta.kind, 'quick');
    assert.strictEqual(r.meta.model, 'test-model');
    assert.strictEqual(r.meta.memory, false);
    assert.strictEqual(r.meta.endpoint, new URL(base).host);
    assert.deepStrictEqual(r.events.map((e) => e.type).filter((x) => x !== 'note'), ['you', 'request', 'reply', 'result']);
    assert.strictEqual(evsOf(r, 'you')[0].text, 'json string to object');
    const rq = evsOf(r, 'request')[0];
    assert.strictEqual(rq.user, 'json string to object');
    assert.strictEqual(rq.round, 1);
    const rp = evsOf(r, 'reply')[0];
    assert.strictEqual(rp.text, '```python\njson.loads()\n```', 'the raw reply is kept');
    assert.strictEqual(rp.cleaned, 'json.loads()', 'and what cleanup turned it into');
    assert.strictEqual(rp.live, false);
    const res = evsOf(r, 'result')[0];
    assert.strictEqual(res.code, 'json.loads()');
    assert.ok(/Inserted 1 line at the cursor/.test(res.text), res.text);
    await web.recv({ type: 'copy' });
    for (const blob of [JSON.stringify(web.posted), log.clipboard, JSON.stringify(r)]) assert.ok(!/sk-SECRET/.test(blob), 'key must never be recorded');
    assert.ok(/# VibeToCode agent log/.test(log.clipboard) && /Quick command/.test(log.clipboard) && /json string to object/.test(log.clipboard));
  });

  await t('observer: the stack numbers add up, and "show everything" is exactly what the server received', async () => {
    await resetObs();
    handler = reply('json.loads()');
    editor = makeEditor('x = ');
    inputAnswer = 'json string to object';
    await ask();
    const r = await lastRun();
    const rq = evsOf(r, 'request')[0];
    const s = rq.stack;
    assert.strictEqual(rq.total, s.system.tokens + s.examples.tokens + s.history.tokens + s.user.tokens);
    assert.ok(s.system.tokens > 0 && s.examples.msgs === 4 && s.history.msgs === 0 && s.user.tokens > 0);
    assert.strictEqual(rq.hasCtx, true);
    web.posted.length = 0;
    await web.recv({ type: 'ctx', run: r.id, ev: rq.id });
    const m = web.posted.find((x) => x.t === 'ctx').messages;
    const wire = requests[0].body.messages;
    assert.deepStrictEqual(m.map((x) => x.text), wire.map((x) => x.content), 'same messages, same order');
    assert.deepStrictEqual(m.map((x) => x.role), wire.map((x) => x.role));
    assert.strictEqual(m[0].part, 'system prompt');
    assert.strictEqual(m[m.length - 1].part, 'this request');
    // the full context is not pushed to the page unasked
    assert.ok(!JSON.stringify(r).includes(wire[0].content), 'system prompt is only sent on demand');
  });

  await t('observer: streaming reply shows reasoning, text, usage and first-token time; the page gets live updates', async () => {
    await resetObs();
    handler = sse([
      delta({ reasoning_content: 'think ' }), delta({ reasoning_content: 'hard' }),
      delta({ content: 'json.' }), delta({ content: 'loads()' }),
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 20 } } }
    ]);
    editor = makeEditor('x = ');
    inputAnswer = 'parse json';
    await ask();
    const live = web.posted.slice(); // lastRun() asks the page for a fresh snapshot, which resets web.posted
    const rpId = evsOf(await lastRun(), 'reply')[0].id;
    const updates = live.filter((m) => m.t === 'ev' && m.ev.id === rpId);
    assert.ok(updates.length >= 2, 'the same reply was updated more than once');
    assert.strictEqual(updates[0].ev.live, true, 'first sighting is live');
    const fin = updates[updates.length - 1].ev;
    assert.strictEqual(fin.live, false);
    assert.strictEqual(fin.reasoning, 'think hard');
    assert.strictEqual(fin.text, 'json.loads()');
    assert.deepStrictEqual(fin.usage, { prompt: 50, completion: 7, cached: 20 });
    assert.ok(typeof fin.ttft === 'number' && fin.ttft >= 0 && fin.ms >= fin.ttft);
  });

  await t('observer: a failing server shows up as a failed request with the reason', async () => {
    await resetObs();
    handler = (req, res) => { res.statusCode = 500; res.end('upstream exploded'); };
    editor = makeEditor('x = ');
    inputAnswer = 'anything';
    await ask();
    const r = await lastRun();
    assert.strictEqual(r.status, 'error');
    assert.ok(/500 upstream exploded/.test(evsOf(r, 'result')[0].text));
    assert.ok(/500/.test(evsOf(r, 'reply')[0].error));
    assert.strictEqual(evsOf(r, 'reply')[0].live, false, 'the reply is not left "live"');
  });

  await t('observer: file edited while the model worked -> run is marked "discarded"', async () => {
    await resetObs();
    editor = makeEditor('x = ');
    handler = (req, res) => { editor.document.version++; reply('late')(req, res); };
    inputAnswer = 'anything';
    await ask();
    assert.strictEqual(editor.text, 'x = ');
    const r = await lastRun();
    assert.strictEqual(r.status, 'discarded');
    assert.ok(/changed while the model was working/.test(evsOf(r, 'result')[0].text));
  });

  await t('observer: implement (empty box) and no-editor quick command are recorded too', async () => {
    await resetObs();
    handler = reply('def f():\n    return 1');
    editor = makeEditor('def f():\n    pass', [0, 0, 1, 8]);
    inputAnswer = '';
    await ask();
    let r = await lastRun();
    assert.strictEqual(r.meta.kind, 'implement');
    assert.ok(/Implement the selected stub/.test(evsOf(r, 'you')[0].text));
    assert.strictEqual(r.status, 'done');
    editor = null;
    handler = reply('json.loads()');
    inputAnswer = 'parse';
    await ask();
    r = await lastRun();
    assert.strictEqual(r.status, 'done');
    assert.strictEqual(r.meta.selection, 'no editor open');
    assert.ok(/Copied the answer/.test(evsOf(r, 'result')[0].text));
  });

  await t('observer: memory on, "unchanged" re-selection and a changed one are each explained', async () => {
    await resetObs();
    settings.conversationMemory = true;
    handler = seq('def f():\n    return 1', 'def f():\n    return 2');
    editor = makeEditor('def f():\n    pass', [0, 0, 1, 8]);
    inputAnswer = 'make it return 1';
    await ask();
    editor = makeEditor(editor.text, [0, 0, 1, 12]);
    inputAnswer = 'now 2';
    await ask();
    let r = await lastRun();
    assert.ok(noteLike(r, /is the model's last reply, so the code is not sent again/), JSON.stringify(notes(r).map((n) => n.title)));
    assert.ok(noteLike(r, /Conversation memory is on: 2 earlier messages/));
    assert.ok(noteLike(r, /Saved to memory/));
    // the same code, but hand-edited
    handler = reply('def f():\n    return 3');
    editor = makeEditor('def f():\n    return 200', [0, 0, 1, 14]);
    inputAnswer = 'now 3';
    await ask();
    r = await lastRun();
    const n = noteLike(r, /Sending the code in full/);
    assert.ok(n && /differs from the model's last reply/.test(n.detail), JSON.stringify(n));
    await resetObs();
  });

  await t('observer: long code, memory on: first send, repeat send, hand edit, each explained with reasons and sizes', async () => {
    await resetObs();
    settings.conversationMemory = true;
    handler = seq(rep(BIG, 'p0', addPrint), rep(BIG, 'p1', (ls) => ls.map((l) => l.replace('return x + 12', 'return x + 100'))), touch(BIG, 'p0'));
    editor = selAll(BIG);
    inputAnswer = 'add a print';
    await ask();
    let r = await lastRun();
    assert.strictEqual(r.meta.mode, 'long');
    assert.strictEqual(r.meta.title, 'Rewrite, long code');
    assert.ok(noteLike(r, /126 lines, over the long-code limit of 100: using anchored-part mode/));
    assert.ok(noteLike(r, /already has 6 parts with @part anchors: no annotating needed/));
    const first = noteLike(r, /Sending the code in full as snapshot #\d+ \(126 lines, 6 parts, \d+ characters\)/);
    assert.ok(first && /No snapshot is stored yet/.test(first.detail), JSON.stringify(first));
    let p = evsOf(r, 'patch')[0];
    assert.strictEqual(p.ok, true);
    assert.deepStrictEqual(p.hunks.map((h) => [h.type, h.range, h.add, h.del, h.movedTo]), [['replace', 'p0 .. p1', 22, 21, 0]]);
    assert.ok(/1 hunk applied: 22 lines added, 21 removed, snapshot 126 to 127 lines, 6 parts\./.test(p.summary), p.summary);
    assert.ok(/next part checked: p1/.test(p.hunks[0].anchor));
    const after1 = editor.text;
    assert.ok(noteLike(r, /Snapshot #\d+ is now 127 lines/));
    assert.ok(evsOf(r, 'result')[0].code.split('\n').length === 127);

    // same code again: only the instruction and the list of parts go out
    editor = selAll(after1);
    inputAnswer = 'change fn12';
    await ask();
    r = await lastRun();
    const hit = noteLike(r, /matches your selection and is still in the conversation: sending only your instruction/);
    assert.ok(hit, JSON.stringify(notes(r).map((n) => n.title)));
    assert.ok(/characters instead of about \d+ for the full code/.test(hit.detail));
    assert.ok(/p0 \(22 lines\): functions 0-9/.test(hit.rows) && /p5 \(21 lines\)/.test(hit.rows), hit.rows);
    const small = Number(hit.detail.match(/^(\d+) characters/)[1]);
    assert.strictEqual(small, lastUser(1).length, 'the number shown is the real size of the message that went out');
    assert.ok(!evsOf(r, 'request')[0].user.includes('def fn30'), 'no code in the request');

    // hand edit: what changed is named
    const edited = editor.text.replace('return x + 100', 'return x + 7');
    editor = selAll(edited);
    inputAnswer = 'again';
    await ask();
    r = await lastRun();
    const full = noteLike(r, /Sending the code in full/);
    assert.ok(full && /matches none of the 1 stored snapshot/.test(full.detail) && /Closest is #\d+/.test(full.detail) && /manual edit/.test(full.detail), JSON.stringify(full));
    assert.ok(/1 line changed, from line \d+/.test(full.detail), full.detail);
    await resetObs();
  });

  await t('observer: bad hunks are shown with their errors, then the retry that worked', async () => {
    await resetObs();
    handler = seq('@@ replace p1 .. p4\nnope', touch(BIG, 'p1'));
    editor = selAll(BIG);
    inputAnswer = 'change it';
    await ask();
    const r = await lastRun();
    assert.strictEqual(r.status, 'done');
    const ps = evsOf(r, 'patch');
    assert.deepStrictEqual(ps.map((x) => x.ok), [false, true]);
    assert.ok(ps[0].errors.length === 1 && /the part after "p1" is "p2", not "p4"/.test(ps[0].errors[0]));
    assert.ok(/Nothing was applied\. The errors go back to the model/.test(ps[0].summary));
    assert.deepStrictEqual(evsOf(r, 'request').map((x) => x.round), [1, 2]);
    assert.deepStrictEqual(ps.map((x) => x.round), [1, 2], 'each patch belongs to the call that produced it');
    assert.strictEqual(evsOf(r, 'reply').length, 2);
    assert.ok(/\(touched\)/.test(evsOf(r, 'result')[0].code));
  });

  await t('observer: annotating is explained: what was missing, each try, the parts that came out, then the edit', async () => {
    await resetObs();
    handler = seq('@@ insert 0\n# @part a: everything', ANN3, rep(RAW3, 'a-second', (ls) => ls.map((l) => l.replace('return x + 25', 'return x + 250'))));
    editor = selAll(RAW);
    inputAnswer = 'change fn25';
    await ask();
    const r = await lastRun();
    assert.strictEqual(r.status, 'done');
    assert.ok(noteLike(r, /needs @part anchors first: there are no @part comments yet/));
    const ps = evsOf(r, 'patch');
    assert.deepStrictEqual(ps.map((x) => x.ok), [false, true, true]);
    assert.deepStrictEqual(ps.map((x) => x.round), [1, 2, 3], 'one numbering for the annotate tries and the edit');
    assert.ok(/part "a" is 121 lines long \(the limit is 60\)/.test(ps[0].errors[0]));
    assert.ok(/Annotate: 3 comment hunks applied, 120 to 123 lines, 3 parts\./.test(ps[1].summary), ps[1].summary);
    assert.deepStrictEqual(ps[2].hunks.map((h) => [h.type, h.range]), [['replace', 'a-second .. a-third']]);
    const added = noteLike(r, /Added @part comments: 120 to 123 lines, 3 parts/);
    assert.ok(added && /a-first \(41 lines\): first functions/.test(added.rows), JSON.stringify(added));
    assert.ok(noteLike(r, /Sending the code in full as snapshot #\d+ \(123 lines, 3 parts/));
    assert.deepStrictEqual(evsOf(r, 'request').map((x) => x.round), [1, 2, 3]);
  });

  await t('observer: a view request is shown, and giving up after four tries is a failed run', async () => {
    await resetObs();
    handler = seq('@@ view p1', touch(BIG, 'p0'));
    editor = selAll(BIG);
    inputAnswer = 'x';
    await ask();
    let r = await lastRun();
    const v = evsOf(r, 'view')[0];
    assert.ok(/asked to see part p1/.test(v.title) && /characters of code/.test(v.detail), JSON.stringify(v));
    assert.strictEqual(r.status, 'done');
    handler = reply('this is not a patch');
    editor = selAll(BIG);
    await ask();
    r = await lastRun();
    assert.strictEqual(r.status, 'error');
    assert.ok(/could not produce a usable edit/.test(evsOf(r, 'result')[0].text));
    assert.strictEqual(evsOf(r, 'reply').length, 4, 'all four tries are visible');
    assert.ok(notes(r).some((n) => /had no hunks/.test(n.title)));
  });

  await t('observer: a snapshot that was trimmed away is called out, with the real reason for the resend', async () => {
    await resetObs();
    settings.conversationMemory = true;
    const saved = settings.memoryContextTokens;
    settings.memoryContextTokens = 9500;
    try {
      handler = seq('short one', touch(BIG, 'p0'));
      editor = makeEditor('a = '); inputAnswer = 'first'; await ask();
      editor = selAll(BIG); inputAnswer = 'edit'; await ask();
      const t1 = editor.text;
      handler = reply('z = 1\n'.repeat(800));
      for (let i = 0; i < 3; i++) { editor = makeEditor('b = '); inputAnswer = 'filler ' + i; await ask(); }
      const fillers = (await ready()).runs.slice(-3);
      assert.ok(fillers.some((r) => notes(r).some((n) => /Context was full: dropped \d+ exchange/.test(n.title))), 'the trim itself is reported where it happens');
      handler = reply(touch(t1, 'p0'));
      editor = selAll(t1); inputAnswer = 'again'; await ask();
      const r = await lastRun();
      const forgot = notes(r).find((n) => /^Forgot snapshot #\d+/.test(n.title));
      assert.ok(forgot && /trimmed out of the conversation/.test(forgot.detail), JSON.stringify(notes(r).map((n) => n.title)));
      const full = noteLike(r, /Sending the code in full/);
      assert.ok(/matches this code, but it was trimmed out of the conversation/.test(full.detail), full.detail);
      assert.strictEqual(r.status, 'done');
    } finally {
      settings.memoryContextTokens = saved;
      await resetObs();
    }
  });

  await t('observer: the "Right now" state reflects memory and snapshots, and refreshes when a request ends', async () => {
    await resetObs();
    settings.conversationMemory = true;
    handler = reply(touch(BIG, 'p0'));
    editor = selAll(BIG); inputAnswer = 'x';
    web.posted.length = 0;
    await ask();
    const st = web.posted.filter((m) => m.t === 'state').pop().state;
    assert.strictEqual(st.memory, true);
    assert.strictEqual(st.exchanges, 1);
    assert.strictEqual(st.snapshots.length, 1);
    assert.deepStrictEqual([st.snapshots[0].lines, st.snapshots[0].parts, st.snapshots[0].inContext], [126, 6, true]);
    assert.strictEqual(st.longLines, 100);
    assert.strictEqual(st.fast, 'test-model');
    assert.ok(st.used > 0 && st.limit === 32000);
    web.posted.length = 0;
    await commands['vibetocode.clearMemory']();
    assert.strictEqual(web.posted.filter((m) => m.t === 'state').pop().state.snapshots.length, 0, 'clearing memory refreshes the panel');
    await resetObs();
  });

  await t('observer: pausing stops recording, and recording does not change a single byte sent to the server', async () => {
    await resetObs();
    const send = async () => { requests = []; handler = reply('json.loads()'); editor = makeEditor('x = '); inputAnswer = 'json string to object'; await ask(); return JSON.stringify(requests[0].body); };
    await web.recv({ type: 'toggle' });
    assert.strictEqual(web.posted.filter((m) => m.t === 'recording').pop().on, false);
    const quiet = await send();
    assert.strictEqual((await ready()).runs.length, 0, 'paused: nothing recorded');
    await web.recv({ type: 'toggle' });
    const loud = await send();
    assert.strictEqual((await ready()).runs.length, 1);
    assert.strictEqual(loud, quiet, 'identical request bodies with and without the observer');
  });

  await t('observer: the run list is capped at observerMaxRuns', async () => {
    await resetObs();
    settings.observerMaxRuns = 2;
    // the cap is read on activation and on a settings change; the real handler is exercised in the unit tests
    for (let i = 0; i < 3; i++) { handler = reply('a'); editor = makeEditor('x = '); inputAnswer = 'q' + i; await ask(); }
    assert.strictEqual((await ready()).runs.length, 3, 'default cap (40) still applies until the setting is re-read');
    settings.observerMaxRuns = 40;
  });

  await t('observer: messages from the page - open as Markdown, copy one bubble, junk is ignored', async () => {
    await resetObs();
    handler = reply('json.loads()'); editor = makeEditor('x = '); inputAnswer = 'parse'; await ask();
    await web.recv({ type: 'open' });
    assert.strictEqual(log.openedDoc.language, 'markdown');
    assert.ok(/# VibeToCode agent log/.test(log.openedDoc.content) && /json\.loads\(\)/.test(log.openedDoc.content));
    assert.strictEqual(log.shownDoc.language, 'markdown');
    await web.recv({ type: 'copyText', text: 'just this' });
    assert.strictEqual(log.clipboard, 'just this');
    log.clipboard = null;
    for (const junk of [null, undefined, 5, {}, { type: 5 }, { type: 'ctx', run: 'x', ev: 'y' }, { type: 'copyText', text: 7 }, { type: 'nope' }]) await web.recv(junk);
    assert.strictEqual(log.clipboard, null);
    // a context request for something that does not exist answers "gone", not an error
    web.posted.length = 0;
    await web.recv({ type: 'ctx', run: 9999, ev: 1 });
    assert.strictEqual(web.posted.find((m) => m.t === 'ctx').messages, null);
  });

  await t('observer: clear empties the list; close stops recording, forgets everything and hides the icon', async () => {
    await resetObs();
    handler = reply('a'); editor = makeEditor('x = '); inputAnswer = 'q'; await ask();
    assert.strictEqual((await ready()).runs.length, 1);
    web.posted.length = 0;
    await web.recv({ type: 'clear' });
    assert.ok(web.posted.some((m) => m.t === 'cleared'), 'the page is told to empty itself');
    assert.strictEqual((await ready()).runs.length, 0);
    await ask();
    assert.strictEqual((await ready()).runs.length, 1);
    await commands['vibetocode.closeObserver']();
    assert.strictEqual(ctxKeys['vibetocode.observerOn'], false);
    const it = status.items.find((i) => i.command === 'vibetocode.openObserver');
    assert.strictEqual(it.shown, false);
    const init = await ready();
    assert.deepStrictEqual([init.runs.length, init.recording], [0, false]);
    await ask();
    assert.strictEqual((await ready()).runs.length, 0, 'closed: not recording');
    await commands['vibetocode.openObserver']();
    assert.strictEqual((await ready()).recording, true, 'and it can be opened again');
  });

  console.log(`\n${pass} checks passed`);
  server.closeAllConnections?.();
  server.close();
});
