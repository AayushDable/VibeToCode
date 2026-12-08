'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { clean, stripThink, isPrivateHost, checkEndpoint, extractText, extractDelta, createSSEParser, createThinkSplitter, fitIndent, sameCode, extractUsage, fmtTokens, memoryUser, middleOut, estimateTokens, numberLines, countLines, parsePatch, resolveHunks, applyHunks, isAnchor, findParts, anchorReport, dedupeAnchors, partIndex, partLimit, annotateUser, partUser, viewParts, parsePartPatch, resolvePartHunks, applyPartOps, resolveAnnotations } = require('../lib');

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

// ---- long-code mode: line hunks (used by the annotate pass) ----
const DOC = ['import os', '', 'def load(path):', '    f = open(path)', '    data = f.read()', '    return data', '', 'def main():', '    print(load("a.txt"))'];
const ids = (l) => l.map((_, i) => i + 1);
const run = (lines, raw, origin) => {
  const r = resolveHunks(lines, parsePatch(raw).hunks);
  if (r.errors) return r;
  return { ...applyHunks(lines, origin || ids(lines), r.ops), ops: r.ops };
};

test('numberLines and countLines', () => {
  assert.strictEqual(numberLines(['a', '', '  b']), '1| a\n2|\n3|   b');
  assert.strictEqual(numberLines(['x', 'y'], 10), '10| x\n11| y');
  assert.strictEqual(countLines('\n\na\nb\n\n'), 2);
});

test('parsePatch: headers, anchors, bodies', () => {
  const { hunks } = parsePatch('@@ replace 4-6 | f = open(path)\n  new1\n  new2\n@@ insert after 9 | print(x | y)\n  z\n@@ delete 3\n@@ view 10-20\n@@ view');
  assert.deepStrictEqual(hunks.map((h) => [h.type, h.a, h.b]), [['replace', 4, 6], ['insert', 9, null], ['delete', 3, null], ['view', 10, 20], ['view', null, null]]);
  assert.strictEqual(hunks[1].anchor, 'print(x | y)', 'a | inside the anchor is kept');
  assert.deepStrictEqual(hunks[0].body, ['  new1', '  new2']);
});

test('parsePatch: tolerates fences, preamble, "N| " prefixes, trailing @@, think blocks', () => {
  assert.deepStrictEqual(parsePatch('Sure!\n```\n@@ replace 2 | x\n  a\n  b\n```').hunks[0].body, ['  a', '  b'], 'whole-reply fence');
  assert.deepStrictEqual(parsePatch('@@ replace 2 | x\n```python\n  a\n```\n@@ delete 5').hunks[0].body, ['  a'], 'fence per hunk');
  assert.deepStrictEqual(parsePatch('@@ replace 2\n2|   a\n3|   b').hunks[0].body, ['  a', '  b'], 'copied line numbers');
  assert.strictEqual(parsePatch('@@ replace 7-9 @@ | 7| foo').hunks[0].anchor, 'foo');
  assert.strictEqual(parsePatch('<think>@@ delete 1</think>@@ delete 2').hunks.length, 1);
  assert.deepStrictEqual(parsePatch('@@ replace 1\nx\n\n\n@@ delete 4').hunks[0].body, ['x'], 'blank line between hunks is dropped');
  assert.deepStrictEqual(parsePatch('@@ insert 1\n\ndef f():\n    pass').hunks[0].body, ['', 'def f():', '    pass'], 'a leading blank line is kept');
});

test('parsePatch: a body line that merely starts with @@ is not a header', () => {
  assert.deepStrictEqual(parsePatch('@@ replace 1\n@@count += 1').hunks[0].body, ['@@count += 1']);
  assert.strictEqual(parsePatch('no hunks here').hunks.length, 0);
});

test('hunks: replace, insert and delete apply against the same numbering', () => {
  const r = run(DOC, '@@ replace 4-6 | f = open(path)\n    with open(path) as f:\n        return f.read()\n@@ insert 9 | print(load("a.txt"))\n    print("done")\n@@ delete 2 |');
  assert.deepStrictEqual(r.lines, ['import os', 'def load(path):', '    with open(path) as f:', '        return f.read()', '', 'def main():', '    print(load("a.txt"))', '    print("done")']);
  assert.deepStrictEqual(r.origin, [1, 3, 0, 0, 7, 8, 9, 0]);
});

test('hunks: insert after N and replace starting at N+1 keep their order; two inserts at one spot keep theirs', () => {
  const l = ['a', 'b', 'c'];
  assert.deepStrictEqual(run(l, '@@ insert 1 | a\nX\n@@ replace 2 | b\nB').lines, ['a', 'X', 'B', 'c']);
  assert.deepStrictEqual(run(l, '@@ insert 3 | c\nX\n@@ insert 3 | c\nY').lines, ['a', 'b', 'c', 'X', 'Y']);
  assert.deepStrictEqual(run(l, '@@ insert 0\nTOP').lines, ['TOP', 'a', 'b', 'c']);
  assert.deepStrictEqual(run(l, '@@ replace 1-3 | a\nonly').lines, ['only']);
});

test('hunks: a wrong line number is healed when the anchor occurs exactly once nearby', () => {
  const r = run(DOC, '@@ replace 5 | f = open(path)\n    f = open(path, "rb")'); // really line 4
  assert.strictEqual(r.lines[3], '    f = open(path, "rb")');
  assert.strictEqual(r.lines.length, DOC.length);
  assert.strictEqual(r.lines[4], '    data = f.read()');
});

test('hunks: a wrong anchor that cannot be healed is an error that shows the real lines', () => {
  const r = run(DOC, '@@ replace 5 | something else entirely\nx');
  assert.ok(r.errors && /line 5 is not/.test(r.errors[0]) && /4\| {5}f = open\(path\)/.test(r.errors[0]), JSON.stringify(r.errors));
  const dup = ['x = compute(a)', 'y = 1', 'x = compute(a)', 'z = 2', 'q = 3', 'r = 4', 'w = 5'];
  assert.ok(run(dup, '@@ replace 2 | x = compute(a)\nnope').errors, 'two candidates nearby: refuse to guess');
  assert.ok(run(['}', 'a', '}', 'b'], '@@ replace 2 | }\nx').errors, 'short anchors are never used to relocate');
});

test('hunks: anchor is optional, a marked truncation is fine, indentation and spacing do not matter', () => {
  assert.strictEqual(run(DOC, '@@ replace 4\n    f = None').lines[3], '    f = None');
  assert.strictEqual(run(DOC, '@@ replace 4 | f = open(...\n    f = None').lines[3], '    f = None');
  assert.strictEqual(run(DOC, '@@ replace 4 |    f   =  open(path)\n    f = None').lines[3], '    f = None');
});

test('hunks: out of range, backwards and overlapping hunks are rejected', () => {
  assert.ok(run(DOC, '@@ replace 40-41\nx').errors);
  assert.ok(run(DOC, '@@ replace 6-4\nx').errors);
  assert.ok(run(DOC, '@@ replace 3-5\nx\n@@ replace 5-6\ny').errors);
  assert.ok(run(DOC, '@@ replace 3-5\nx\n@@ insert 4\ny').errors, 'insert inside a replaced range');
  assert.ok(!run(DOC, '@@ replace 3-5\nx\n@@ insert 5\ny').errors, 'insert right after the replaced range is fine');
  assert.ok(!run(DOC, '@@ replace 3-5\nx\n@@ insert 2\ny').errors, 'and right before it');
});

test('hunks: relocation needs the whole line to match, so "return x + 1" never lands on "return x + 10"', () => {
  const l = ['def a():', '    return x + 10', '    return x + 11', 'def b():', '    return x + 1', 'def c():'];
  const r = run(l, '@@ replace 2 | return x + 1\n    return 0'); // wrong number: it is line 5
  assert.strictEqual(r.lines[4], '    return 0');
  assert.strictEqual(r.lines[1], '    return x + 10');
  assert.strictEqual(run(l, '@@ replace 5 | return x + 1 ...\n    return 0').lines[4], '    return 0', 'a trailing ... marks a cut-off anchor');
});

test('hunks: an unmarked prefix is NOT accepted as the anchor', () => {
  const l = ['a = 1', 'return x + 10', 'b = 2'];
  const r = run(l, '@@ replace 2 | return x + 1\nX');
  assert.ok(r.errors, 'must not treat "return x + 10" as "return x + 1"');
});

// ---- long-code mode: anchored parts ----
const CODE = [
  '# @part imports: standard library imports', 'import os', '',
  '# @part load-file: reads a file', 'def load(path):', '    f = open(path)', '    return f.read()', '',
  '# @part main: entry point', 'def main():', '    print(load("a"))'
];
const edit = (src, raw) => {
  const r = resolvePartHunks(src, parsePartPatch(raw).hunks.filter((h) => h.type !== 'view'));
  return r.errors ? r : { ops: r.ops, lines: applyPartOps(src, r.ops) };
};

test('anchors: comment syntax of many languages is recognised, ordinary comments are not', () => {
  for (const l of ['# @part a: x', '// @part a: x', '    // @part a-b_c: x', '-- @part a: x', '/* @part a: x */', '<!-- @part a: x -->', '; @part a: x', '% @part a', "' @part a: x", '#@part a']) {
    assert.ok(isAnchor(l), l);
  }
  for (const l of ['# a part of the code', 'x = "@part a"', '# @part', '# @partial a: x', 'part a: x', '']) assert.strictEqual(isAnchor(l), null, l);
  assert.deepStrictEqual(isAnchor('/* @part a-b: does x */'), { id: 'a-b', desc: 'does x' });
  assert.deepStrictEqual(isAnchor('#@part a'), { id: 'a', desc: '' });
});

test('findParts: start, exclusive end, size; lines before the first anchor are an implicit part "top"', () => {
  assert.deepStrictEqual(findParts(CODE).map((p) => [p.id, p.start, p.end, p.n]), [['imports', 0, 3, 3], ['load-file', 3, 8, 5], ['main', 8, 11, 3]]);
  const raw = findParts(['a', 'b']);
  assert.deepStrictEqual(raw.map((p) => [p.id, p.anchor, p.n]), [['top', false, 2]]);
  const lead = findParts(['x', '# @part a: y', 'z']);
  assert.deepStrictEqual(lead.map((p) => [p.id, p.anchor]), [['top', false], ['a', true]]);
});

test('anchorReport: says what is missing, and only that', () => {
  assert.strictEqual(anchorReport(CODE).ok, true);
  assert.deepStrictEqual(anchorReport(['a', 'b']).problems, ['there are no @part comments yet']);
  const long = ['# @part big: all', ...Array(70).fill('x = 1')];
  assert.deepStrictEqual(anchorReport(long, 60).problems, ['part "big" is 71 lines long (the limit is 60)']);
  assert.ok(anchorReport(['x', ...CODE]).problems[0].startsWith('the first 1 lines have no @part comment'));
  assert.ok(/used twice: a/.test(anchorReport(['# @part a', 'x', '# @part a', 'y']).problems[0]));
});

test('partLimit follows the long-code threshold', () => {
  assert.strictEqual(partLimit(100), 60);
  assert.strictEqual(partLimit(10), 20);
  assert.strictEqual(partLimit(undefined), 60);
});

test('dedupeAnchors renames only the id of a repeated anchor, never onto an id that exists', () => {
  const r = dedupeAnchors(['# @part a: x', '1', '# @part a: y', '2', '// @part a: z', '# @part a-2: w']);
  assert.deepStrictEqual(r.lines, ['# @part a: x', '1', '# @part a-3: y', '2', '// @part a-4: z', '# @part a-2: w']);
  assert.deepStrictEqual(r.renamed, [{ from: 'a', to: 'a-3' }, { from: 'a', to: 'a-4' }]);
  assert.deepStrictEqual(dedupeAnchors(CODE).renamed, []);
});

test('partIndex lists parts with sizes and descriptions', () => {
  assert.strictEqual(partIndex(CODE), '  imports (3 lines): standard library imports\n  load-file (5 lines): reads a file\n  main (3 lines): entry point');
  assert.ok(/no @part comments/.test(partIndex(['a'])));
});

test('annotateUser: says what is missing and numbers the lines', () => {
  const u = annotateUser('python', { id: 4, lines: ['a', '', 'b'], problems: ['there are no @part comments yet'] });
  assert.ok(/^Annotate \(python\): add @part comments so the code is split into parts of about 15 to 40 lines\.\nWhat is missing: there are no @part comments yet\.\n\nSnapshot 4 \(3 lines\):\n1\| a\n2\|\n3\| b$/.test(u), u);
});

test('partUser: the code in full the first time, a pointer plus the list of parts afterwards', () => {
  const full = partUser('python', 'add x', { id: 3, lines: CODE });
  assert.ok(full.startsWith('Edit (python): add x\n\nSnapshot 3 (11 lines, 3 parts):\n# @part imports'), full);
  assert.ok(full.endsWith('print(load("a"))'));
  const same = partUser('python', 'again', { id: 3, now: CODE });
  assert.ok(/^Edit \(python\): again\n\nSnapshot 3 is unchanged/.test(same) && /11 lines now/.test(same) && /load-file \(5 lines\): reads a file/.test(same) && !/def load/.test(same), same);
});

test('viewParts: named parts in their current text, or everything', () => {
  const one = viewParts(2, CODE, ['load-file']);
  assert.ok(!one.whole && /part "load-file", current text:\n# @part load-file: reads a file\ndef load/.test(one.text) && !/def main/.test(one.text));
  assert.ok(viewParts(2, CODE, []).whole && viewParts(2, CODE, ['all']).whole);
  const bad = viewParts(2, CODE, ['nope']);
  assert.ok(/There is no part "nope"/.test(bad.text) && /main \(3 lines\)/.test(bad.text));
});

test('parsePartPatch: headers in all the ways a model writes them', () => {
  const h = (raw) => parsePartPatch(raw).hunks.map((x) => [x.type, x.pos, x.id, x.next]);
  assert.deepStrictEqual(h('@@ replace load-file .. main'), [['replace', null, 'load-file', 'main']]);
  assert.deepStrictEqual(h('@@ replace load-file - main @@'), [['replace', null, 'load-file', 'main']]);
  assert.deepStrictEqual(h('@@replace load-file to main'), [['replace', null, 'load-file', 'main']]);
  assert.deepStrictEqual(h('@@ replace @part load-file .. @part main'), [['replace', null, 'load-file', 'main']]);
  assert.deepStrictEqual(h('@@ replace main .. end'), [['replace', null, 'main', 'END']]);
  assert.deepStrictEqual(h('@@ insert after main .. END'), [['insert', 'after', 'main', 'END']]);
  assert.deepStrictEqual(h('@@ insert before main'), [['insert', 'before', 'main', '']]);
  assert.deepStrictEqual(h('@@ insert main .. END'), [['insert', 'after', 'main', 'END']]);
  assert.deepStrictEqual(h('@@ delete load-file .. main | whatever'), [['delete', null, 'load-file', 'main']]);
  assert.deepStrictEqual(parsePartPatch('@@ view a b, c').hunks[0].ids, ['a', 'b', 'c']);
  assert.deepStrictEqual(parsePartPatch('@@ view').hunks[0].ids, []);
});

test('parsePartPatch: preamble, fences, think blocks, blank lines between hunks', () => {
  assert.deepStrictEqual(parsePartPatch('Sure!\n```\n@@ replace a .. b\nx\ny\n```').hunks[0].body, ['x', 'y']);
  assert.strictEqual(parsePartPatch('<think>@@ delete a</think>@@ delete b').hunks.length, 1);
  assert.deepStrictEqual(parsePartPatch('@@ replace a .. b\nx\n\n\n@@ delete c').hunks[0].body, ['x']);
  assert.deepStrictEqual(parsePartPatch('@@ replace a .. b\n@@count += 1').hunks[0].body, ['@@count += 1'], 'a body line starting with @@ but not a header word');
  assert.strictEqual(parsePartPatch('no hunks here').hunks.length, 0);
});

test('parts: replace one part, insert a new one after the last; blank separators are kept or added', () => {
  const r = edit(CODE, '@@ replace load-file .. main\n# @part load-file: reads lines\ndef load(path):\n    return []\n@@ insert after main .. END\n# @part extra: more\nx = 1');
  assert.deepStrictEqual(r.lines, [
    '# @part imports: standard library imports', 'import os', '',
    '# @part load-file: reads lines', 'def load(path):', '    return []', '',
    '# @part main: entry point', 'def main():', '    print(load("a"))', '',
    '# @part extra: more', 'x = 1'
  ]);
});

test('parts: a replacement without its own anchor keeps the part\'s anchor line', () => {
  const r = edit(CODE, '@@ replace load-file .. main\ndef load(path):\n    return 1');
  assert.deepStrictEqual(r.lines.slice(3, 7), ['# @part load-file: reads a file', 'def load(path):', '    return 1', '']);
});

test('parts: a part can be split in two, renamed, or deleted', () => {
  const split = edit(CODE, '@@ replace load-file .. main\n# @part open: opens\ndef opener(path):\n    return open(path)\n# @part read: reads\ndef load(path):\n    return opener(path).read()');
  assert.deepStrictEqual(findParts(split.lines).map((p) => p.id), ['imports', 'open', 'read', 'main']);
  const del = edit(CODE, '@@ delete load-file .. main');
  assert.deepStrictEqual(findParts(del.lines).map((p) => p.id), ['imports', 'main']);
  assert.strictEqual(del.lines.length, 6);
});

test('parts: insert before a part, insert in the middle, and an insert next to a replaced part keep their order', () => {
  const top = edit(CODE, '@@ insert before imports\n# @part shebang: first line\n#!/usr/bin/env python');
  assert.deepStrictEqual(findParts(top.lines).map((p) => p.id), ['shebang', 'imports', 'load-file', 'main']);
  assert.strictEqual(top.lines[2], '', 'a blank line separates the new part from the next one');
  const mid = edit(CODE, '@@ insert after load-file .. main\n# @part helper: helps\ndef h():\n    pass\n@@ replace main .. END\n# @part main: entry point\ndef main():\n    h()');
  assert.deepStrictEqual(findParts(mid.lines).map((p) => p.id), ['imports', 'load-file', 'helper', 'main']);
  assert.ok(mid.lines.join('\n').includes('def h():\n    pass\n\n# @part main'));
  const two = edit(CODE, '@@ insert after imports .. load-file\n# @part one: 1\na = 1\n@@ insert after imports .. load-file\n# @part two: 2\nb = 2');
  assert.deepStrictEqual(findParts(two.lines).map((p) => p.id), ['imports', 'one', 'two', 'load-file', 'main'], 'two inserts at one spot keep their order');
});

test('parts: a wrong "next part" is caught and the real parts are listed', () => {
  const r = edit(CODE, '@@ replace load-file .. imports\nx');
  assert.ok(r.errors && /the part after "load-file" is "main", not "imports"/.test(r.errors[0]) && /Parts now:\n {2}imports \(3 lines\)/.test(r.errors[0]), JSON.stringify(r.errors));
  assert.ok(/"main" is the last part/.test(edit(CODE, '@@ replace main .. imports\nx').errors[0]));
  assert.ok(!edit(CODE, '@@ replace main\n# @part main: e\nx').errors, 'NEXT may be left out');
});

test('parts: unknown ids, empty bodies, an insert without an anchor, the same part twice', () => {
  assert.ok(/there is no part "nope"/.test(edit(CODE, '@@ replace nope .. main\nx').errors[0]));
  assert.ok(/no new lines after the header \(use delete/.test(edit(CODE, '@@ replace main .. END\n\n   \n').errors[0]));
  assert.ok(/must start with an @part comment/.test(edit(CODE, '@@ insert after main .. END\nx = 1').errors[0]));
  assert.ok(/already changed by hunk 1/.test(edit(CODE, '@@ replace main .. END\na\n@@ delete main .. END').errors[0]));
  assert.ok(/no part id/.test(edit(CODE, '@@ replace\nx').errors[0]));
  assert.ok(edit(['# @part only: x', 'a'], '@@ delete only .. END').errors, 'the only part cannot be deleted');
  assert.ok(/there is no part "top"/.test(edit(['x', 'y'], '@@ replace top .. END\nz').errors[0]), 'the implicit part has no anchor to name');
});

test('parts: ids repeated by an edit are renamed afterwards, not rejected', () => {
  const r = edit(CODE, '@@ insert after main .. END\n# @part imports: again\nx = 1');
  assert.deepStrictEqual(dedupeAnchors(r.lines).renamed, [{ from: 'imports', to: 'imports-2' }]);
});

test('annotations: only inserted @part comments are accepted; the code itself is never touched', () => {
  const raw = ['import os', '', 'def f():', '    pass', '', 'def g():', '    pass'];
  const ok = resolveAnnotations(raw, parsePatch('@@ insert 0\n# @part top: imports\n@@ insert 2 |\n# @part f: f\n@@ insert 5\n# @part g: g').hunks);
  assert.ok(ok.ops, JSON.stringify(ok.errors));
  const out = applyHunks(raw, raw.map(() => 0), ok.ops).lines;
  assert.deepStrictEqual(out.filter((l) => !isAnchor(l)), raw, 'removing the anchors gives the original back');
  assert.deepStrictEqual(findParts(out).map((p) => p.id), ['top', 'f', 'g']);
  assert.ok(/only "@@ insert N/.test(resolveAnnotations(raw, parsePatch('@@ replace 1\n# @part a: x').hunks).errors[0]));
  assert.ok(/must be an @part comment, not "x = 1"/.test(resolveAnnotations(raw, parsePatch('@@ insert 2\n# @part a: x\nx = 1').hunks).errors[0]));
  assert.ok(/no @part comment/.test(resolveAnnotations(raw, parsePatch('@@ insert 2\n\n').hunks).errors[0]));
  assert.ok(resolveAnnotations(raw, parsePatch('@@ insert 4 | def zzz():\n# @part a: x').hunks).errors, 'the line check of the old protocol still applies');
});
