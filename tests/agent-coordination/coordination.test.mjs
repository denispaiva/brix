import test from 'node:test';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { start, step } from '../../packages/cli/agent-coordination/index.mjs';

const sha = 'a'.repeat(40);
const actor = { workspaceId: 'ws', sessionId: 'review', role: 'peer' };
const input = {
  runId: 'run', repository: 'demo', task: 'task', branch: 'topic', sha,
  reviewer: actor, corrector: { ...actor, workspaceId: 'source', sessionId: 'fix', role: 'author' },
  authorizations: [{ authority: 'owner', runId: 'run', repository: 'demo', task: 'task', sha,
    actions: ['send', 'create', 'checkout', 'restore'] }],
};

// Synthetic driver. A durable checkpoint is committed before invoking an effect.
function driver(options = {}) {
  let run = start({ ...input, ...options });
  let now = 0;
  const observation = {
    version: 'agent-coordination.v1', repository: 'demo', branch: 'topic', sha,
    clean: true, operation: 'none', compatible: true, extraCost: 0,
    session: 'idle', delivery: 'absent', provider: 'example', model: 'small',
    ref: { name: 'topic', sha }, canExecute: true,
  };
  return {
    observation,
    get run() { return run; },
    advance(ms) { now += ms; },
    tick(overrides = {}, decision) {
      const party = run.phase === 'correction' ? input.corrector : actor;
      const result = step(JSON.parse(JSON.stringify(run)), {
        ...party, ...observation, ...overrides, now, messageId: run.messageId,
      }, decision);
      run = result.run;
      return result;
    },
    reply(kind, extra = {}) {
      return this.tick({ delivery: 'received', reply: {
        runId: run.runId, sha: run.sha, cycle: run.cycle, messageId: run.messageId,
        sessionId: run.phase === 'correction' ? 'fix' : 'review',
        id: 'response-' + run.messageId, kind, evidence: 'fixture-1', ...extra,
      } });
    },
  };
}

test('existing session, send and recover a reply after restart', () => {
  const d = driver();
  assert.equal(d.tick().command.action, 'send');
  d.reply('approved');
  assert.equal(d.run.result, 'approved');
  assert.equal(d.run.model, 'small');
  assert.deepEqual(d.run.authorizations, input.authorizations);
  assert.equal(d.tick().command, null);
});

test('uncertain send waits for ACK timeout, then retries once with same identity', () => {
  const d = driver();
  const first = d.tick().command;
  assert.equal(d.tick().command, null);
  d.advance(120000);
  assert.equal(d.tick({ delivery: 'unknown' }).command, null);
  assert.equal(d.tick({ session: 'active' }).command, null);
  assert.deepEqual(d.tick().command, first);
  d.advance(120000);
  assert.equal(d.tick().command, null);
});

test('ack and incomplete reply cannot approve or reset review deadline', () => {
  const d = driver();
  d.tick();
  d.reply('ack');
  const deadline = d.run.deadline;
  d.advance(100);
  d.reply('ack');
  d.reply('approved', { evidence: null });
  assert.equal(d.run.result, null);
  assert.equal(d.run.deadline, deadline);
  d.advance(900000);
  assert.equal(d.tick({ session: 'active' }).diagnostic, 'timeout');
});

test('missing session created only for explicit identity and authority', () => {
  const d = driver();
  const create = d.tick({ session: 'missing' }).command;
  assert.equal(create.action, 'create');
  assert.equal(create.sessionId, actor.sessionId);
  assert.equal(d.tick().command.action, 'send');
  assert.equal(driver({ authorizations: [] }).tick({ session: 'missing' }).command, null);
});

for (const [reason, override] of Object.entries({
  busy: { session: 'active' }, dirty: { clean: false }, operation: { operation: 'rebase' },
  divergent: { sha: 'b'.repeat(40) }, branch: { branch: 'other' }, incompatible: { compatible: false },
  permissions: { canExecute: false }, extraCost: { extraCost: 1 }, unknownCost: { extraCost: null },
})) test('preflight rejects ' + reason, () => assert.equal(driver().tick(override).command, null));

test('save original ref before checkout and restore only with clean idle exact ref', () => {
  const d = driver();
  const ref = { name: 'prior', sha: 'b'.repeat(40) };
  assert.equal(d.tick({ ref }).command.action, 'checkout');
  assert.deepEqual(d.run.originalReviewerRef, ref);
  d.observation.ref = { name: null, sha };
  d.tick();
  d.reply('approved');
  assert.equal(d.tick({ clean: false }).command, null);
  assert.equal(d.tick({ session: 'active' }).command, null);
  assert.equal(d.tick().command.action, 'restore');
  assert.equal(d.tick({ ref }).run.state, 'done');
});

test('changed target after review invalidates verdict, preserves grants', () => {
  const d = driver();
  d.tick();
  d.reply('approved');
  d.tick({ sha: 'c'.repeat(40) });
  assert.equal(d.run.result, 'stale');
  assert.deepEqual(d.run.authorizations, input.authorizations);
});

test('late and cross-cycle messages ignored, bounded three cycles', () => {
  const d = driver();
  for (let i = 1; i <= 3; i++) {
    d.tick();
    d.reply('approved', { cycle: i - 1 });
    d.reply('approved', { sessionId: 'wrong' });
    assert.equal(d.run.result, null);
    d.reply('changes');
    if (i < 3) {
      d.tick();
      d.reply('ack');
      assert.equal(d.run.deadline, 1800000);
      d.reply('corrected', { id: 'corrected-' + i });
    }
  }
  assert.equal(d.run.result, 'exhausted');
  assert.equal(d.tick().command, null);
});

test('correction that changes SHA needs a fresh grant and keeps the cycle budget', () => {
  const d = driver();
  const nextSha = 'b'.repeat(40);
  d.tick();
  d.reply('changes');
  d.tick();
  const reply = { runId: 'run', sessionId: 'fix', sha, newSha: nextSha, cycle: 1,
    messageId: d.run.messageId, id: 'fix-1', kind: 'corrected', evidence: 'fixture-2' };
  d.tick({ sha: nextSha, ref: { name: 'topic', sha: nextSha }, delivery: 'received', reply });
  assert.equal(d.run.cycle, 2);
  assert.equal(d.run.sha, nextSha);
  const atNewHead = { sha: nextSha, ref: { name: 'topic', sha: nextSha } };
  assert.equal(d.tick(atNewHead).command, null);
  assert.deepEqual(d.run.authorizations, input.authorizations);
  const renewed = { ...input.authorizations[0], sha: nextSha };
  const resumed = step({ ...d.run, authorizations: [...d.run.authorizations, renewed] },
    { ...d.observation, ...actor, ...atNewHead, now: 100, messageId: d.run.messageId });
  assert.equal(resumed.command.action, 'send');
});

test('foreign observation cannot claim an absent delivery for retry', () => {
  const d = driver();
  d.tick();
  const result = step(d.run, { ...d.observation, ...actor, now: 120000, messageId: 'unrelated' });
  assert.equal(result.command, null);
});

test('stale cleanup goes back to reviewer and releases checkout after restore', () => {
  const d = driver();
  const original = { name: 'prior', sha: 'd'.repeat(40) };
  d.tick({ ref: original });
  d.observation.ref = { name: null, sha };
  d.tick();
  d.reply('changes');
  const moved = { sha: 'b'.repeat(40) };
  assert.equal(d.tick(moved).command, null);
  const restore = d.tick(moved).command;
  assert.equal(restore.sessionId, 'review');
  assert.equal(restore.action, 'restore');
  d.tick({ ...moved, ref: original });
  assert.equal(d.tick(moved).command, null);
});

test('dirty review cannot approve, partial with fresh id cannot approve', () => {
  const d = driver();
  d.tick();
  d.observation.clean = false;
  d.reply('approved');
  assert.equal(d.run.result, null);
  d.observation.clean = true;
  d.reply('approved', { id: 'partial', evidence: null });
  assert.equal(d.run.result, null);
});

test('correction head can arrive before its correlated completion', () => {
  const d = driver();
  d.tick();
  d.reply('changes');
  d.tick();
  const next = 'b'.repeat(40);
  const changed = { sha: next, ref: { name: 'topic', sha: next } };
  assert.equal(d.tick({ ...changed, session: 'active', delivery: 'received' }).command, null);
  assert.equal(d.run.result, null);
  d.tick({ ...changed, delivery: 'received', reply: { kind: 'corrected', runId: 'run',
    sha, newSha: next, cycle: 1, messageId: d.run.messageId, sessionId: 'fix', id: 'fixed', evidence: 'fixture' } });
  assert.equal(d.run.sha, next);
});

test('checkout requires a restoration grant before moving ref', () => {
  const d = driver({ authorizations: [{ ...input.authorizations[0], actions: ['checkout', 'send'] }] });
  assert.equal(d.tick({ ref: { name: 'prior', sha: 'b'.repeat(40) } }).command, null);
});

test('delayed approval from first review cannot finish the second review', () => {
  const d = driver();
  d.tick();
  const old = { runId: 'run', sessionId: 'review', messageId: d.run.messageId, cycle: 1,
    id: 'late', sha, kind: 'approved', evidence: 'fixture' };
  d.reply('changes');
  d.tick();
  d.reply('corrected');
  d.tick();
  d.tick({ delivery: 'received', reply: old });
  assert.equal(d.run.result, null);
  d.reply('approved');
  assert.equal(d.run.result, 'approved');
});

test('unrecognized restriction on a grant fails closed', () => {
  const d = driver({ authorizations: [{ ...input.authorizations[0], onlyRole: 'other' }] });
  assert.equal(d.tick().command, null);
});

test('acknowledged correction interrupted mid-execution resumes without sending again', () => {
  const d = driver();
  d.tick();
  d.reply('changes');
  d.tick();
  d.reply('ack');
  d.advance(1800000);
  assert.equal(d.tick({ session: 'active', delivery: 'unknown' }).diagnostic, 'timeout');
  d.reply('corrected', { id: 'after-interruption' });
  assert.equal(d.run.cycle, 2);
  assert.equal(d.run.phase, 'review');
});

test('correction cannot claim a different new SHA from the observed head', () => {
  const d = driver();
  d.tick();
  d.reply('changes');
  d.tick();
  d.reply('corrected', { newSha: 'd'.repeat(40) });
  assert.equal(d.run.phase, 'correction');
  assert.equal(d.run.cycle, 1);
});

test('divergent cleanup does not repeat if original ref was restored', () => {
  const d = driver();
  const original = { name: 'prior', sha: 'd'.repeat(40) };
  d.tick({ ref: original });
  d.observation.ref = { name: null, sha };
  d.tick();
  d.reply('approved');
  d.tick();
  d.tick({ ref: original });
  d.tick({ sha: 'c'.repeat(40) });
  assert.equal(d.tick({ sha: 'c'.repeat(40) }).command, null);
});

test('setup cannot create a session or move a ref for an unauthorized send', () => {
  const d = driver({ authorizations: [{ ...input.authorizations[0], actions: ['create', 'checkout', 'restore'] }] });
  assert.equal(d.tick({ session: 'missing' }).command, null);
  assert.equal(d.tick({ ref: { name: 'prior', sha: 'd'.repeat(40) } }).command, null);
});

const original = { name: 'base', sha: 'd'.repeat(40) };
const detached = { name: null, sha };
const nextSha = 'b'.repeat(40);
const nextRef = { name: null, sha: nextSha };
const nextGrant = { ...input.authorizations[0], sha: nextSha };

function secondReview(newActions) {
  const d = driver();
  d.tick({ ref: original });
  d.observation.ref = detached;
  assert.equal(d.tick().command.action, 'send');
  d.reply('changes');
  d.observation.ref = { name: 'topic', sha };
  d.tick();
  d.observation.sha = nextSha;
  d.observation.ref = { name: 'topic', sha: nextSha };
  d.reply('corrected', { newSha: nextSha });
  d.observation.ref = detached;
  if (newActions) d.run.authorizations.push({ ...nextGrant, actions: newActions });
  return d;
}

for (const applied of [false, true]) test('second checkout recovery, applied=' + applied, () => {
  const d = secondReview(nextGrant.actions);
  const checkout = d.tick().command;
  assert.equal(checkout.action, 'checkout');
  assert.deepEqual(d.run.checkedOutRef, detached);
  if (!applied) {
    assert.equal(d.tick().command, null);
    d.advance(120000);
    assert.deepEqual(d.tick().command, checkout);
  }
  d.observation.ref = nextRef;
  assert.equal(d.tick().command.action, 'send');
  assert.deepEqual(d.run.checkedOutRef, nextRef);
  d.reply('approved');
  assert.deepEqual(d.tick().command.target, original);
  assert.equal(d.tick({ ref: original }).run.state, 'done');
});

for (const applied of [false, true]) test('divergence during second checkout compensates observed revision, applied=' + applied, () => {
  const d = secondReview(nextGrant.actions);
  d.tick();
  d.observation.sha = 'c'.repeat(40);
  d.observation.ref = applied ? nextRef : detached;
  d.tick();
  const restore = d.tick().command;
  assert.equal(restore?.action, 'restore');
  assert.equal(restore.sha, d.observation.ref.sha);
  assert.deepEqual(restore.target, original);
});

for (const actions of [[], ['send']]) test('missing new grant releases reviewer and resumes: ' + actions, () => {
  const d = secondReview(actions);
  const restore = d.tick().command;
  assert.equal(restore?.action, 'restore');
  assert.equal(restore.sha, sha);
  assert.deepEqual(restore.target, original);
  d.observation.ref = original;
  assert.equal(d.tick().run.state, 'await-authorization');
  assert.equal(d.tick().command, null);
  d.run.authorizations.push(nextGrant);
  assert.deepEqual(d.tick().command.target, nextRef);
  d.observation.ref = nextRef;
  assert.equal(d.tick().command.action, 'send');
  d.reply('approved');
  assert.equal(d.run.cycle, 2);
  assert.deepEqual(d.run.evidence.map(e => e.kind), ['changes', 'corrected', 'approved']);
  assert.notEqual(d.tick().command.operationId, restore.operationId);
});

test('late correction for changed head remains recoverable after deadline', () => {
  const d = driver();
  d.tick();
  d.reply('changes');
  d.tick();
  d.reply('ack');
  d.advance(1800001);
  d.observation.sha = nextSha;
  d.observation.ref = { name: 'topic', sha: nextSha };
  assert.equal(d.tick({ session: 'active' }).diagnostic, 'timeout');
  d.reply('corrected', { newSha: nextSha, sessionId: 'other' });
  assert.equal(d.run.sha, sha);
  d.reply('corrected', { newSha: nextSha, id: 'late-correction' });
  assert.equal(d.run.result, null);
  assert.equal(d.run.sha, nextSha);
  assert.equal(d.run.cycle, 2);
});

for (const field of ['workspaceId', 'sessionId']) test('participants must have distinct ' + field, () => {
  assert.throws(() => start({ ...input, reviewer: { ...actor, [field]: input.corrector[field] } }), TypeError);
});

test('maxCycles accepts only integers from one to three', () => {
  for (const maxCycles of [1, 2, 3]) assert.equal(start({ ...input, maxCycles }).maxCycles, maxCycles);
  for (const maxCycles of [0, 1.5, 4]) assert.throws(() => start({ ...input, maxCycles }), TypeError);
});

test('timeout configuration persists and controls retries and both phases', () => {
  assert.deepEqual(start(input).timeouts, { ack: 120000, review: 900000, correction: 1800000 });
  const timeouts = { ack: 5, review: 25, correction: 40 };
  const d = driver({ timeouts });
  const send = d.tick().command;
  d.advance(4);
  assert.equal(d.tick().command, null);
  d.advance(1);
  assert.deepEqual(d.tick().command, send);
  d.reply('ack');
  assert.equal(d.run.deadline, 30);
  d.reply('changes', { id: 'change' });
  d.tick();
  d.reply('ack');
  assert.equal(d.run.deadline, 45);
});

test('invalid timeout settings fail closed', () => {
  for (const timeouts of [null, [], 'slow', { typo: 1 }, { ack: 0 }, { review: -1 },
    { correction: 0.5 }, { ack: Number.MAX_SAFE_INTEGER + 1 }])
    assert.throws(() => start({ ...input, timeouts }), TypeError);
});

test('documented module import runs from clone root', () => {
  const root = new URL('../../', import.meta.url);
  const doc = readFileSync(new URL('docs/agent-coordination.md', root), 'utf8');
  const [statement] = doc.match(/^import .*;$/m);
  execFileSync(process.execPath, ['--input-type=module', '-e', statement], { cwd: root, stdio: 'pipe' });
});

test('missing second reviewer compensates until create is granted for the new revision', () => {
  const d = secondReview(['send', 'checkout', 'restore']);
  d.observation.session = 'missing';
  const restore = d.tick().command;
  assert.equal(restore?.action, 'restore');
  assert.equal(restore.sha, sha);
  d.observation.ref = original;
  assert.equal(d.tick().run.state, 'await-authorization');
  d.run.authorizations.push({ ...nextGrant, actions: ['create'] });
  const create = d.tick().command;
  assert.equal(create.action, 'create');
  assert.equal(create.sessionId, actor.sessionId);
  assert.equal(create.sha, nextSha);
  assert.equal(d.tick({ session: 'idle' }).command.action, 'checkout');
});

function awaiting(phase) {
  const d = driver({ timeouts: { ack: 5, review: 10, correction: 20 } });
  d.tick({ ref: original });
  d.observation.ref = detached;
  d.tick();
  if (phase === 'correction') {
    d.reply('changes');
    d.observation.ref = { name: 'topic', sha };
    d.tick();
  }
  d.reply('ack');
  return d;
}

function release(d) {
  return { action: 'release', messageId: d.run.messageId, lastMessageProcessed: d.run.lastMessageProcessed,
    reason: 'no-final-response', evidenceRefs: ['fixture-inbox', 'fixture-session'] };
}

for (const phase of ['review', 'correction']) {
  for (const session of ['idle', 'missing']) test('explicit release after ' + phase + ' deadline, session ' + session, () => {
    const d = awaiting(phase);
    const request = release(d);
    const prior = structuredClone(d.run.evidence);
    const participant = d.run.sessionId;
    const limit = d.run.deadline;
    d.observation.sha = nextSha;
    d.observation.session = session;
    d.advance(limit - 1);
    assert.equal(d.tick({}, request).run.result, null);
    d.advance(1);
    assert.equal(d.tick().run.result, null);
    assert.equal(d.tick({}, request).run.result, 'aborted');
    const record = d.run.evidence.at(-1);
    assert.deepEqual(d.run.evidence.slice(0, -1), prior);
    assert.deepEqual(record.evidenceRefs, request.evidenceRefs);
    assert.equal(record.reason, request.reason);
    assert.equal(record.messageId, request.messageId);
    assert.equal(record.sessionId, participant);
    assert.equal(record.delivery, 'absent');
    assert.equal(record.observedSha, nextSha);
    assert.equal(d.run.sessionId, actor.sessionId);
    assert.equal(d.run.cycle, 1);
    assert.deepEqual(d.run.authorizations, input.authorizations);
    d.observation.ref = detached;
    const restore = d.tick().command;
    assert.equal(restore.action, 'restore');
    assert.equal(restore.sha, sha);
    assert.deepEqual(restore.target, original);
    d.observation.ref = original;
    assert.equal(d.tick().run.state, 'done');
    d.reply('approved');
    assert.equal(d.run.result, 'aborted');
    assert.equal(d.run.evidence.length, prior.length + 1);
  });
}

test('release fails closed on uncertainty, contradictory observations and stale decisions', () => {
  const d = awaiting('review');
  d.advance(10);
  const request = release(d);
  for (const obs of [{ session: 'active' }, { session: 'running' }, { session: 'unknown' },
    { delivery: 'received' }, { delivery: 'unknown' }, { reply: { id: 'unreconciled' } }]) {
    assert.equal(d.tick(obs, request).diagnostic, 'release-precondition');
    assert.equal(d.run.result, null);
  }
  for (const invalid of [{ messageId: 'prior' }, { lastMessageProcessed: null }, { evidenceRefs: [] }, { reason: '' }]) {
    assert.equal(d.tick({}, { ...request, ...invalid }).diagnostic, 'release-precondition');
    assert.equal(d.run.result, null);
  }
});

test('correlated late correction wins over a concurrent release decision', () => {
  const d = awaiting('correction');
  d.advance(21);
  d.tick({ sha: nextSha, ref: { name: 'topic', sha: nextSha }, delivery: 'received', reply: {
    kind: 'corrected', id: 'late', runId: 'run', sessionId: 'fix', sha, newSha: nextSha,
    cycle: 1, messageId: d.run.messageId, evidence: 'fixture-final',
  } }, release(d));
  assert.equal(d.run.sha, nextSha);
  assert.equal(d.run.cycle, 2);
  assert.equal(d.run.result, null);
});

test('late superseded checkout after confirmed restoration requires operator handoff', () => {
  const d = secondReview(nextGrant.actions);
  assert.equal(d.tick().command.action, 'checkout');
  d.observation.sha = 'c'.repeat(40);
  d.tick();
  assert.equal(d.tick().command.action, 'restore');
  assert.equal(d.tick({ ref: original }).run.state, 'done');
  const late = d.tick({ ref: nextRef });
  assert.equal(late.diagnostic, 'restore-ref-conflict');
  assert.equal(late.command, null);
  assert.equal(d.tick({ ref: original }).diagnostic, 'restore-ref-conflict');
});

test('a completed review of a superseded revision remains stale', () => {
  const d = awaiting('review');
  d.observation.sha = nextSha;
  d.reply('approved', { id: 'late-review' });
  assert.equal(d.run.result, 'stale');
});

test('explicit release at ACK timeout needs no Git or agent action', () => {
  const d = driver();
  d.tick();
  d.advance(120000);
  const result = d.tick({ session: 'missing' }, release(d));
  assert.equal(result.run.result, 'aborted');
  assert.equal(result.run.state, 'done');
  assert.equal(result.command, null);
});

test('late ack on moved HEAD advances the applicable release deadline', () => {
  const d = driver({ timeouts: { ack: 5, correction: 20 } });
  d.tick();
  d.reply('changes');
  d.tick();
  d.advance(5);
  d.observation.sha = nextSha;
  d.reply('ack');
  assert.equal(d.run.state, 'acknowledged');
  assert.equal(d.run.deadline, 25);
  assert.equal(d.tick({}, release(d)).diagnostic, 'release-precondition');
});
