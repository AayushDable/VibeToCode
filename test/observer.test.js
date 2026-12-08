'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createObserver, NULL_REC, diffStat, describeDiff, hostOf, toMarkdown } = require('../observer');

test('not recording: begin gives a handle that does nothing and nothing is emitted', () => {
  const o = createObserver();
  const seen = [];
  o.subscribe((m) => seen.push(m));
  const rec = o.begin({});
  assert.strictEqual(rec, NULL_REC);
  rec.note('info', 'x'); rec.request({}); rec.reply().chunk('content', 'a'); rec.end('done');
  assert.deepStrictEqual(seen, []);
  assert.deepStrictEqual(o.snapshot(), []);
});

test('events keep their order; full context stays off the wire but is available on demand', () => {
  const o = createObserver();
  o.setRecording(true);
  const rec = o.begin({ kind: 'rewrite' });
  rec.you('do it');
  const rq = rec.request({ system: 'SYS', shots: [{ role: 'user', content: 'EX' }], past: [{ role: 'user', content: 'HIST-MARKER' }], user: 'NOW', model: 'm' });
  const rp = rec.reply();
  rp.chunk('reasoning', 'hm'); rp.chunk('content', 'ok');
  rp.done({ raw: 'ok', reasoning: 'hm', cleaned: 'ok', usage: { prompt: 5, completion: 1, cached: null } });
  rec.end('done', 'fine', '', 'ok');
  const snap = o.snapshot();
  assert.deepStrictEqual(snap[0].events.map((e) => e.type), ['you', 'request', 'reply', 'result']);
  assert.ok(!JSON.stringify(snap).includes('HIST-MARKER') && !JSON.stringify(snap).includes('SYS'));
  assert.strictEqual(snap[0].events[1].hasCtx, true);
  assert.strictEqual(snap[0].events[2].cleaned, undefined, 'no cleanup note when nothing changed');
  const ctx = o.getContext(snap[0].id, rq.id);
  assert.deepStrictEqual(ctx.map((m) => m.text), ['SYS', 'EX', 'HIST-MARKER', 'NOW']);
  assert.strictEqual(o.getContext(999, 1), null);
});

test('streaming updates are throttled, and the final state is always delivered', async () => {
  const o = createObserver();
  o.setRecording(true);
  const seen = [];
  o.subscribe((m) => m.t === 'ev' && m.ev.type === 'reply' && seen.push(m.ev));
  const rec = o.begin({});
  rec.request({ system: 's', user: 'u' });
  const rp = rec.reply();
  for (let i = 0; i < 50; i++) rp.chunk('content', 'x');
  rp.done({ raw: 'x'.repeat(50) });
  assert.ok(seen.length <= 3, 'not one message per chunk: ' + seen.length);
  assert.strictEqual(seen[seen.length - 1].live, false);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(seen[seen.length - 1].live, false, 'a late timer never overwrites the final state');
});

test('only the newest runs are kept; clear empties; setMax trims', () => {
  const o = createObserver({ max: 2 });
  o.setRecording(true);
  for (let i = 0; i < 4; i++) o.begin({}).end('done');
  assert.deepStrictEqual(o.snapshot().map((r) => r.n), [3, 4]);
  o.setMax(1);
  assert.strictEqual(o.snapshot().length, 1);
  o.clear();
  assert.strictEqual(o.snapshot().length, 0);
});

test('a throwing listener cannot break a request', () => {
  const o = createObserver();
  o.setRecording(true);
  o.subscribe(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => o.begin({}).end('done'));
});

test('diffStat / describeDiff name what changed', () => {
  const a = ['a', 'b', 'c', 'd'];
  assert.ok(diffStat(a, a.slice()).same);
  assert.ok(diffStat(['a  ', 'b'], ['a', 'b']).same, 'trailing whitespace ignored');
  assert.strictEqual(describeDiff(diffStat(a, ['a', 'X', 'c', 'd']), 4, 4), '1 line changed, from line 2');
  const d = diffStat(a, ['a', 'b', 'N1', 'N2', 'c', 'd']);
  assert.deepStrictEqual([d.firstDiff, d.oldChanged, d.newChanged], [3, 0, 2]);
  assert.ok(/before, 6 now/.test(describeDiff(d, 4, 6)));
});

test('hostOf drops credentials and paths', () => {
  assert.strictEqual(hostOf('https://user:pw@api.example.com:8080/v1?k=1'), 'api.example.com:8080');
  assert.strictEqual(hostOf('nonsense'), '');
});

test('markdown export survives backticks in the content', () => {
  const o = createObserver();
  o.setRecording(true);
  const rec = o.begin({ title: 'T', model: 'm' });
  rec.request({ system: 's', user: 'a ``` b' });
  rec.end('done', 'ok');
  const md = toMarkdown(o.runs);
  assert.ok(md.includes('````\na ``` b\n````'), md);
});

test('the page builds DOM with textContent only (model output can never run as HTML)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'media', 'observer.html'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(html));
  assert.ok(!/<[a-z]+[^>]*\sstyle=/i.test(html), 'no inline style attributes (the policy forbids them)');
  assert.ok(/style-src 'nonce-\{\{nonce\}\}'/.test(html) && /script-src 'nonce-\{\{nonce\}\}'/.test(html));
});
