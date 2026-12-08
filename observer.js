'use strict';
// Agent Observer: records what happens during a request so it can be shown in the sidebar.
// No VS Code APIs in here, so it can be tested on its own.
//
// A "run" is one Ctrl+I request. It holds a timeline of events:
//   you      what the person asked (instruction, command or stub)
//   note     something the extension decided or noticed (level: decision | info | warn | error)
//   request  one call to the model, with a breakdown of what was sent
//   reply    the model's answer, streamed in live (reasoning, text, token usage)
//   patch    long-code mode: the hunks the model sent and what became of each
//   view     long-code mode: the model asked to see lines of the snapshot
//   result   how the run ended
//
// Nothing is recorded unless recording is on. The API key never reaches this module: it
// only sees prompts, replies and sizes. Everything lives in memory and goes when the window
// reloads.

const { estimateTokens } = require('./lib');

// What a run handle looks like when nobody is watching: every method does nothing.
const noop = () => {};
const NULL_REPLY = { chunk: noop, done: noop, fail: noop };
const NULL_REC = {
  on: false,
  id: 0,
  meta: noop,
  you: noop,
  note: noop,
  request: noop,
  reply: () => NULL_REPLY,
  patch: noop,
  view: noop,
  round: 0,
  end: noop
};

const sumChars = (msgs) => msgs.reduce((n, m) => n + String(m.content || '').length, 0);
function segment(msgs) {
  return { msgs: msgs.length, chars: sumChars(msgs), tokens: msgs.length ? estimateTokens(msgs) : 0 };
}

// How two versions of some code differ, assuming one contiguous edit: the common top and
// bottom are skipped and what is left is the changed part. Lines compare without trailing
// whitespace. Used to explain why a snapshot did not match ("you changed lines 14-16").
function diffStat(oldLines, newLines) {
  const a = oldLines.map((l) => l.replace(/\s+$/, ''));
  const b = newLines.map((l) => l.replace(/\s+$/, ''));
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let bottom = 0;
  while (bottom < a.length - top && bottom < b.length - top && a[a.length - 1 - bottom] === b[b.length - 1 - bottom]) bottom++;
  return {
    same: a.length === b.length && top === a.length,
    firstDiff: top + 1,
    oldChanged: a.length - top - bottom,
    newChanged: b.length - top - bottom
  };
}

// "line 14", "lines 14-16"
const span = (from, n) => (n <= 1 ? 'line ' + from : 'lines ' + from + '-' + (from + n - 1));

// One sentence for a diffStat, from the point of view of "was -> is now".
function describeDiff(d, was, now) {
  if (d.same) return 'identical';
  const parts = [];
  if (d.oldChanged === d.newChanged) parts.push(d.oldChanged + ' line' + (d.oldChanged === 1 ? '' : 's') + ' changed, from ' + span(d.firstDiff, d.oldChanged));
  else parts.push(d.oldChanged + ' line' + (d.oldChanged === 1 ? '' : 's') + ' (' + span(d.firstDiff, d.oldChanged) + ') became ' + d.newChanged);
  if (was !== now) parts.push(was + ' lines before, ' + now + ' now');
  return parts.join('; ');
}

function hostOf(url) {
  try {
    return new URL(String(url)).host;
  } catch (e) {
    return '';
  }
}

function createObserver(opts) {
  const cfg = { max: 40, now: () => Date.now(), ...opts };
  let runs = [];
  let runSeq = 0;
  let evSeq = 0;
  let recording = false;
  const subs = new Set();
  const timers = new Map(); // ev id -> pending throttled update

  const emit = (m) => {
    for (const f of subs) {
      try {
        f(m);
      } catch (e) {
        /* a broken listener must never break a request */
      }
    }
  };
  const head = (r) => ({ id: r.id, n: r.n, at: r.at, status: r.status, ms: r.ms, meta: r.meta });
  // The full context of a request is kept off the wire; the view asks for it on demand.
  const ser = (ev) => ({ ...ev, hasCtx: !!ev._ctx });
  const full = (r) => ({ ...head(r), events: r.events.map(ser) });

  function add(run, type, data) {
    const ev = { id: ++evSeq, type, ms: cfg.now() - run.at, ...data };
    run.events.push(ev);
    emit({ t: 'ev', run: run.id, ev: ser(ev) });
    return ev;
  }
  // Streaming updates are throttled so a fast stream does not flood the view.
  function touch(run, ev, live) {
    const send = () => {
      timers.delete(ev.id);
      emit({ t: 'ev', run: run.id, ev: ser(ev) });
    };
    if (!live) {
      if (timers.has(ev.id)) clearTimeout(timers.get(ev.id));
      return send();
    }
    if (!timers.has(ev.id)) timers.set(ev.id, setTimeout(send, 100));
  }

  function begin(meta) {
    if (!recording) return NULL_REC;
    const run = { id: ++runSeq, n: runSeq, at: cfg.now(), status: 'running', ms: null, meta: { ...meta }, events: [], round: 0 };
    runs.push(run);
    while (runs.length > cfg.max) runs.shift();
    emit({ t: 'run', run: head(run) });
    const changed = () => emit({ t: 'run', run: head(run) });

    return {
      on: true,
      id: run.id,
      meta(p) {
        Object.assign(run.meta, p);
        changed();
      },
      you(text, detail) {
        add(run, 'you', { text: String(text), detail: detail || '' });
      },
      note(level, title, detail, rows) {
        add(run, 'note', { level, title: String(title), detail: detail ? String(detail) : '', rows: rows ? String(rows) : '' });
      },
      // One call to the model. past = earlier messages sent along, shots = the fixed examples.
      request(p) {
        const stack = {
          system: segment([{ content: p.system }]),
          examples: segment(p.shots || []),
          history: segment(p.past || []),
          user: segment([{ content: p.user }])
        };
        const total = stack.system.tokens + stack.examples.tokens + stack.history.tokens + stack.user.tokens;
        const ev = add(run, 'request', { round: ++run.round, model: p.model || '', stack, total, user: String(p.user) });
        Object.defineProperty(ev, '_ctx', {
          value: { system: p.system, shots: p.shots || [], past: (p.past || []).slice(), user: p.user },
          enumerable: false
        });
        emit({ t: 'ev', run: run.id, ev: ser(ev) });
        return ev;
      },
      reply() {
        const t0 = cfg.now();
        const ev = add(run, 'reply', { round: run.round, text: '', reasoning: '', live: true });
        return {
          chunk(kind, text) {
            if (!text) return;
            if (ev.ttft === undefined) ev.ttft = cfg.now() - t0;
            if (kind === 'reasoning') ev.reasoning += text;
            else ev.text += text;
            touch(run, ev, true);
          },
          done(p) {
            ev.live = false;
            ev.ms = cfg.now() - t0;
            if (p.raw !== undefined) ev.text = p.raw;
            if (p.reasoning !== undefined) ev.reasoning = p.reasoning;
            if (p.cleaned !== undefined && p.cleaned !== ev.text) ev.cleaned = p.cleaned;
            if (p.usage) ev.usage = p.usage;
            touch(run, ev, false);
          },
          fail(msg) {
            ev.live = false;
            ev.ms = cfg.now() - t0;
            ev.error = String(msg);
            touch(run, ev, false);
          }
        };
      },
      get round() {
        return run.round; // number of the latest model call
      },
      patch(p) {
        add(run, 'patch', p);
      },
      view(p) {
        add(run, 'view', p);
      },
      end(status, text, detail, code) {
        run.status = status;
        run.ms = cfg.now() - run.at;
        add(run, 'result', { status, text: String(text || ''), detail: detail ? String(detail) : '', code: code === undefined ? '' : String(code) });
        changed();
      }
    };
  }

  return {
    begin,
    subscribe(f) {
      subs.add(f);
      return () => subs.delete(f);
    },
    get recording() {
      return recording;
    },
    setRecording(on) {
      recording = !!on;
      emit({ t: 'recording', on: recording });
    },
    // A run that was still going when it was cleared keeps working into the void; fine.
    clear() {
      runs = [];
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      emit({ t: 'cleared' });
    },
    setMax(n) {
      cfg.max = Math.max(1, Math.floor(Number(n)) || 40);
      while (runs.length > cfg.max) runs.shift();
    },
    snapshot() {
      return runs.map(full);
    },
    get runs() {
      return runs;
    },
    // The messages of one request, in the order the model got them.
    getContext(runId, evId) {
      const run = runs.find((r) => r.id === runId);
      const ev = run && run.events.find((e) => e.id === evId);
      if (!ev || !ev._ctx) return null;
      const c = ev._ctx;
      return [
        { role: 'system', part: 'system prompt', text: c.system },
        ...c.shots.map((m) => ({ role: m.role, part: 'example', text: m.content })),
        ...c.past.map((m) => ({ role: m.role, part: 'earlier in the conversation', text: m.content })),
        { role: 'user', part: 'this request', text: c.user }
      ];
    },
    toMarkdown() {
      return toMarkdown(runs);
    }
  };
}

const fence = (s) => {
  const t = String(s);
  const ticks = '`'.repeat(Math.max(3, (t.match(/`+/g) || []).reduce((m, x) => Math.max(m, x.length), 0) + 1));
  return ticks + '\n' + t + '\n' + ticks;
};
const secs = (ms) => (ms === null || ms === undefined ? '' : (ms / 1000).toFixed(1) + ' s');

// A readable log of everything recorded, for sharing or reading in an editor tab.
function toMarkdown(runs) {
  const out = ['# VibeToCode agent log', ''];
  if (!runs.length) out.push('_No requests recorded._');
  for (const r of runs) {
    const m = r.meta;
    out.push('## Request ' + r.n + ': ' + (m.title || m.kind || 'request') + ' (' + r.status + (r.ms !== null ? ', ' + secs(r.ms) : '') + ')', '');
    const bits = [];
    if (m.model) bits.push('model `' + m.model + '` (' + (m.tier || 'fast') + ')');
    if (m.effort) bits.push('reasoning effort ' + m.effort);
    bits.push('memory ' + (m.memory ? 'on' : 'off'));
    if (m.file) bits.push('file `' + m.file + '`');
    if (m.selection) bits.push(m.selection);
    if (m.endpoint) bits.push('endpoint ' + m.endpoint);
    out.push(bits.join(', '), '');
    for (const e of r.events) {
      const at = '[' + secs(e.ms) + '] ';
      if (e.type === 'you') out.push('**You** ' + at + e.text + (e.detail ? '  \n' + e.detail : ''), '');
      else if (e.type === 'note') {
        out.push('- ' + at + '**' + e.level + ':** ' + e.title + (e.detail ? '  \n  ' + e.detail : ''));
        if (e.rows) out.push('', fence(e.rows));
        out.push('');
      } else if (e.type === 'request') {
        const s = e.stack;
        out.push(
          '### Sent to model (call ' + e.round + ') ' + at,
          '',
          'About ' + e.total + ' tokens: system ' + s.system.tokens + ', examples ' + s.examples.tokens + ' (' + s.examples.msgs + ' msgs), history ' + s.history.tokens + ' (' + s.history.msgs + ' msgs), this request ' + s.user.tokens + ' (estimates).',
          '',
          'This request:',
          '',
          fence(e.user),
          ''
        );
      } else if (e.type === 'reply') {
        out.push('### Model reply ' + at + (e.error ? '(failed: ' + e.error + ')' : ''), '');
        if (e.reasoning) out.push('<details><summary>Reasoning</summary>', '', fence(e.reasoning), '', '</details>', '');
        if (e.text) out.push(fence(e.text), '');
        if (e.cleaned !== undefined) out.push('After cleanup:', '', fence(e.cleaned), '');
        if (e.usage) out.push('Usage: prompt ' + e.usage.prompt + ', completion ' + (e.usage.completion === undefined ? '?' : e.usage.completion) + (e.usage.cached !== null && e.usage.cached !== undefined ? ', cached ' + e.usage.cached : '') + (e.ms ? ', ' + secs(e.ms) : ''), '');
      } else if (e.type === 'patch') {
        out.push('### Edits (call ' + e.round + ') ' + at + (e.ok ? 'applied' : 'rejected'), '');
        for (const h of e.hunks || []) out.push('- ' + h.type + ' ' + h.range + (h.movedTo ? ' (moved to line ' + h.movedTo + ')' : '') + (h.add || h.del ? ' (+' + h.add + ' -' + h.del + ')' : ''));
        for (const x of e.errors || []) out.push('- error: ' + x.split('\n')[0]);
        if (e.summary) out.push('', e.summary);
        out.push('');
      } else if (e.type === 'view') {
        out.push('- ' + at + '**view:** ' + e.title + '\n');
      } else if (e.type === 'result') {
        out.push('**Result:** ' + at + e.status + (e.text ? '. ' + e.text : '') + (e.detail ? '  \n' + e.detail : ''), '');
        if (e.code) out.push('Text inserted:', '', fence(e.code), '');
      }
    }
  }
  return out.join('\n');
}

module.exports = { createObserver, NULL_REC, diffStat, describeDiff, hostOf, toMarkdown };
