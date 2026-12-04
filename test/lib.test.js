'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { clean, stripThink, isPrivateHost, checkEndpoint, extractText, extractDelta, createSSEParser, createThinkSplitter, fitIndent, sameCode, extractUsage, fmtTokens, memoryUser, middleOut, estimateTokens } = require('../lib');

test('clean strips fences and language labels', () => {
  assert.strictEqual(clean('```python\nx = 1\n```'), 'x = 1');
  assert.strictEqual(clean('python: print(1)'), 'print(1)');
  assert.strictEqual(clean('`json.loads()`'), 'json.loads()');
  assert.strictEqual(clean(null), '');
});

test('clean keeps the first line\'s indentation (relative indentation must survive)', () => {
  assert.strictEqual(clean('    a\n        b\n'), '    a\n        b');
  assert.strictEqual(clean('\n\n    a\n    b  \n\n'), '    a\n    b');
  assert.strictEqual(clean('```python\n    a\n        b\n```'), '    a\n        b');
});

test('isPrivateHost accepts only real private addresses', () => {
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.0.10', '172.16.0.1', '172.31.9.9', '::1']) {
    assert.ok(isPrivateHost(h), h);
  }
});

test('isPrivateHost rejects look-alikes and public hosts', () => {
  for (const h of ['10.evil.com', 'localhost.evil.com', '192.168.1.1.evil.com', '172.32.0.1', '8.8.8.8', 'openrouter.ai']) {
    assert.ok(!isPrivateHost(h), h);
  }
});

test('Tailscale hosts are refused by default (setting off or missing)', () => {
  for (const h of ['100.101.102.103', '100.64.0.1', '100.127.255.255', 'my-pc.tail1234.ts.net']) {
    assert.ok(!isPrivateHost(h), h);
    assert.ok(!isPrivateHost(h, {}), h);
    assert.ok(!isPrivateHost(h, { allowTailscale: false }), h);
    assert.ok(checkEndpoint('http://' + h + ':11434/v1', 'k').error, h);
  }
});

test('Tailscale hosts are accepted when allowTailscale is true', () => {
  for (const h of ['100.101.102.103', '100.64.0.1', '100.127.255.255', 'my-pc.tail1234.ts.net']) {
    assert.ok(isPrivateHost(h, { allowTailscale: true }), h);
    const r = checkEndpoint('http://' + h + ':11434/v1', '', { allowTailscale: true });
    assert.ok(r.url && !r.error, h);
  }
});

test('allowTailscale does not open anything else (look-alikes, outside the range, other hosts)', () => {
  const on = { allowTailscale: true };
  for (const h of ['100.63.255.255', '100.128.0.1', '100.1.1.1', 'ts.net', 'evilts.net', 'x.ts.net.evil.com', 'tailscale.com', '8.8.8.8', 'openrouter.ai']) {
    assert.ok(!isPrivateHost(h, on), h);
    assert.ok(checkEndpoint('http://' + h + '/v1', 'k', on).error, h);
  }
  // the setting only has to be exactly true
  assert.ok(!isPrivateHost('100.101.102.103', { allowTailscale: 'true' }));
  assert.ok(!isPrivateHost('100.101.102.103', { allowTailscale: 1 }));
});

test('refusal message points Tailscale users to the setting, other hosts do not get the hint', () => {
  assert.ok(/allowTailscale/.test(checkEndpoint('http://100.101.102.103/v1', 'k').error));
  assert.ok(/allowTailscale/.test(checkEndpoint('http://box.tail1.ts.net/v1', 'k').error));
  assert.ok(!/allowTailscale/.test(checkEndpoint('http://openrouter.ai/v1', 'k').error));
});

test('checkEndpoint: https with key is fine', () => {
  const r = checkEndpoint('https://openrouter.ai/api/v1/', 'k');
  assert.strictEqual(r.url, 'https://openrouter.ai/api/v1/chat/completions');
});

test('checkEndpoint: refuses http to public hosts, even with look-alike names', () => {
  assert.ok(checkEndpoint('http://openrouter.ai/api/v1', 'k').error);
  assert.ok(checkEndpoint('http://10.evil.com/v1', 'k').error);
  assert.ok(checkEndpoint('http://localhost.evil.com/v1', 'k').error);
});

test('checkEndpoint: http to a private host works without a key', () => {
  const r = checkEndpoint('http://192.168.0.10:8080/v1', '');
  assert.strictEqual(r.url, 'http://192.168.0.10:8080/v1/chat/completions');
});

test('checkEndpoint: requires a key for public hosts', () => {
  assert.ok(checkEndpoint('https://openrouter.ai/api/v1', '').error);
});

test('checkEndpoint: rejects bad schemes, junk, and embedded credentials', () => {
  assert.ok(checkEndpoint('file:///etc/passwd', 'k').error);
  assert.ok(checkEndpoint('not a url', 'k').error);
  assert.ok(checkEndpoint('https://user:pass@openrouter.ai/v1', 'k').error);
});

test('extractText handles odd responses', () => {
  assert.strictEqual(extractText({ choices: [{ message: { content: 'hi' } }] }), 'hi');
  assert.strictEqual(extractText({}), null);
  assert.strictEqual(extractText({ choices: [] }), null);
  assert.strictEqual(extractText(null), null);
  assert.strictEqual(extractText({ choices: [{ message: { content: 5 } }] }), null);
});

test('fitIndent: adds base to every line, blank lines stay empty', () => {
  assert.strictEqual(fitIndent('a\n\nb', { base: '    ' }), '    a\n\n    b');
});

test('fitIndent: first line inline gets no base', () => {
  assert.strictEqual(fitIndent('foo(\n    a,\n)', { base: '    ', firstInline: true }), 'foo(\n        a,\n    )');
});

test('fitIndent: removes the model\'s own indentation, keeps relative nesting', () => {
  assert.strictEqual(fitIndent('    if x:\n        y', { base: '' }), 'if x:\n    y');
  assert.strictEqual(fitIndent('  a\n    b', { base: '\t' }), '\ta\n\t  b');
});

test('fitIndent: converts to tabs when the editor uses tabs', () => {
  assert.strictEqual(fitIndent('if x:\n    y\n        z', { base: '\t', insertSpaces: false, tabSize: 4 }), '\tif x:\n\t\ty\n\t\t\tz');
});

test('fitIndent: tabs in the model output are treated as tabSize spaces', () => {
  assert.strictEqual(fitIndent('if x:\n\ty', { base: '    ', tabSize: 4 }), '    if x:\n        y');
});

test('fitIndent: CRLF and empty input are safe', () => {
  assert.strictEqual(fitIndent('a\r\nb', { base: ' ' }), ' a\n b');
  assert.strictEqual(fitIndent('', { base: '    ' }), '');
});

test('clean drops <think> blocks, including an unterminated one', () => {
  assert.strictEqual(clean('<think>a\nb</think>\nx = 1'), 'x = 1');
  assert.strictEqual(clean('<think>never closed'), '');
  assert.strictEqual(stripThink('a<thinking>b</thinking>c'), 'ac');
});

test('extractDelta reads every reasoning field name', () => {
  assert.deepStrictEqual(extractDelta({ choices: [{ delta: { reasoning: 'r', content: 'c' } }] }), { content: 'c', reasoning: 'r' });
  assert.deepStrictEqual(extractDelta({ choices: [{ delta: { reasoning_content: 'r' } }] }), { content: '', reasoning: 'r' });
  assert.deepStrictEqual(extractDelta({ choices: [{ delta: { reasoning_details: [{ text: 'a' }, { text: 'b' }] } }] }), { content: '', reasoning: 'ab' });
  assert.deepStrictEqual(extractDelta({ choices: [{ message: { content: 'x', reasoning_content: 'y' } }] }), { content: 'x', reasoning: 'y' });
  assert.deepStrictEqual(extractDelta({}), { content: '', reasoning: '' });
});

test('SSE parser copes with chunks split anywhere, CRLF, junk and [DONE]', () => {
  const got = [];
  let done = 0;
  const p = createSSEParser((j) => got.push(j.n), () => done++);
  const raw = 'data: {"n":1}\r\n\r\n: keepalive\n\ndata: {"n":2}\n\ndata: not json\n\ndata: [DONE]\n\n';
  for (let i = 0; i < raw.length; i += 3) p.feed(raw.slice(i, i + 3));
  p.end();
  assert.deepStrictEqual(got, [1, 2]);
  assert.strictEqual(done, 1);
});

test('think splitter handles tags split across chunks and stray < characters', () => {
  const sp = createThinkSplitter();
  let c = '', r = '';
  for (const ch of ['a < b <thi', 'nk>x', '</th', 'ink>y']) { const o = sp.feed(ch); c += o.content; r += o.reasoning; }
  const o = sp.flush(); c += o.content; r += o.reasoning;
  assert.strictEqual(c, 'a < b y');
  assert.strictEqual(r, 'x');
});

test('sameCode ignores indentation, tabs, line endings and edge blanks, but not content', () => {
  assert.ok(sameCode('    def f(s):\n        return 1\n  ', 'def f(s):\n    return 1'));
  assert.ok(sameCode('def f():\r\n\treturn 1', '    def f():\n        return 1'));
  assert.ok(!sameCode('a = 1', 'a = 2'));
  assert.ok(!sameCode('', '  '));
});

test('memoryUser formats the three kinds, and the unchanged shorthand omits the code', () => {
  assert.strictEqual(memoryUser('quick', 'python', { text: 'now' }), 'Command (python): now');
  assert.strictEqual(memoryUser('quick', '', { text: 'now' }), 'Command: now');
  assert.strictEqual(memoryUser('implement', 'js', { code: 'f()' }), 'Implement (js):\nf()');
  assert.strictEqual(memoryUser('rewrite', 'js', { instr: 'fix', code: 'f()' }), 'Rewrite (js): fix\n\nCode:\nf()');
  assert.ok(!memoryUser('rewrite', 'js', { instr: 'fix', code: 'f()' }, true).includes('f()'));
});

test('middleOut: no-op under the limit; otherwise drops whole pairs from the middle, keeps head and newest', () => {
  const mk = (n) => {
    const h = [];
    for (let i = 0; i < n; i++) h.push({ role: 'user', content: 'u' + i + 'x'.repeat(300) }, { role: 'assistant', content: 'a' + i + 'y'.repeat(300) });
    return h;
  };
  const small = mk(3);
  assert.strictEqual(middleOut(small, { limit: 100000, fixedTokens: 0 }), small);
  const h = mk(10);
  const r = middleOut(h, { limit: 1500, fixedTokens: 100 });
  assert.strictEqual(r.length % 2, 0);
  assert.strictEqual(r[0].content[0] + r[0].content[1], 'u0');
  assert.deepStrictEqual(r.slice(-2), h.slice(-2));
  assert.ok(r.length < h.length);
  assert.ok(100 + estimateTokens(r) <= 1500);
  r.forEach((m, i) => assert.strictEqual(m.role, i % 2 ? 'assistant' : 'user'));
  // the kept messages are an unchanged head plus an unchanged tail: a middle slice is what vanished
  const idx = r.map((m) => h.indexOf(m));
  const gaps = idx.slice(1).filter((v, i) => v !== idx[i] + 1).length;
  assert.strictEqual(gaps, 1);
});

test('middleOut keeps the newest exchange even when it alone is too big', () => {
  const h = [{ role: 'user', content: 'x'.repeat(9000) }, { role: 'assistant', content: 'y'.repeat(9000) }];
  assert.deepStrictEqual(middleOut(h, { limit: 100, fixedTokens: 0 }), h);
});

test('extractUsage understands OpenAI, DeepSeek and Anthropic-style usage, and ignores junk', () => {
  assert.deepStrictEqual(extractUsage({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 64 } } }), { prompt: 100, completion: 5, cached: 64 });
  assert.deepStrictEqual(extractUsage({ usage: { prompt_tokens: 100, completion_tokens: 5 } }), { prompt: 100, completion: 5, cached: null });
  assert.deepStrictEqual(extractUsage({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } }), { prompt: 100, completion: 5, cached: 80 });
  assert.deepStrictEqual(extractUsage({ usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 70, cache_creation_input_tokens: 20 } }), { prompt: 100, completion: 3, cached: 70 });
  assert.strictEqual(extractUsage({ usage: { prompt_tokens: 'x' } }), null);
  assert.strictEqual(extractUsage({ choices: [] }), null);
  assert.strictEqual(extractUsage(null), null);
  assert.strictEqual(extractUsage({ usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 99 } } }).cached, 10);
});

test('fmtTokens', () => {
  assert.strictEqual(fmtTokens(0), '0');
  assert.strictEqual(fmtTokens(999), '999');
  assert.strictEqual(fmtTokens(1000), '1k');
  assert.strictEqual(fmtTokens(2100), '2.1k');
  assert.strictEqual(fmtTokens(12400), '12.4k');
  assert.strictEqual(fmtTokens(32000), '32k');
  assert.strictEqual(fmtTokens(128000), '128k');
});
