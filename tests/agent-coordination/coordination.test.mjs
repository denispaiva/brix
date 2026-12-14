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
    ref: { name: 'topic', sha }, canExecute: true, contentDigest: 'fixture-content-v1',
  };
  return {
    observation,
    get run() { return run; },
    advance(ms) { now += ms; },
    tick(overrides = {}, decision) {
      const party = run.phase === 'correction' ? input.corrector : actor;
      const obs = { ...party, ...observation, ...overrides, now, messageId: run.messageId };
      // Simulated outbox/receipts. Explicit overrides exercise ambiguous and failed backends.
      if (run.pending && !Object.hasOwn(overrides, 'effect')) {
        const { action, operationId, fingerprint, target } = run.pending;
        const applied = action === 'create' ? obs.session !== 'missing'
          : action === 'send' ? obs.delivery === 'received'
          : target?.sha === obs.ref.sha && target?.name === obs.ref.name;
        const fenced = !applied && ((action === 'checkout' && (obs.sha !== run.sha || obs.session === 'missing')) ||
          (action === 'send' && decision && obs.delivery === 'absent' && !obs.reply && now >= run.deadline &&
            decision.attempt === run.attempt && ['idle','missing'].includes(obs.session)));
        obs.effect = { operationId, fingerprint, status: applied ? 'applied' : fenced ? 'refused' : 'unknown' };
        if (fenced) obs.effect.reason = 'withdrawn-before-dispatch';
      }
      const result = step(JSON.parse(JSON.stringify(run)), obs, decision);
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
    generation: d.run.generation, attempt: d.run.attempt,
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

function receipt(d, status, extra = {}) {
  const { operationId, fingerprint } = d.run.pending;
  return { operationId, fingerprint, status, ...extra };
}

for (const cycle of [1, 2]) test('X1 reacquisition after a fenced checkout, cycle ' + cycle, () => {
  const actions = ['send', 'checkout', 'restore'];
  const d = cycle === 1 ? driver({ authorizations: [{ ...input.authorizations[0], actions }] }) : secondReview(actions);
  if (cycle === 1) d.observation.ref = original;
  const first = d.tick().command;
  d.tick({ session: 'missing' });
  if (cycle === 2) {
    d.observation.ref = original;
    d.tick({ session: 'missing' });
  }
  d.run.authorizations.push({ ...input.authorizations[0], sha: d.run.sha, actions: ['create'] });
  assert.equal(d.tick({ session: 'missing' }).command.action, 'create');
  const next = d.tick().command;
  assert.equal(next.action, 'checkout');
  assert.notEqual(first.operationId, next.operationId);
  d.observation.ref = next.target;
  assert.equal(d.tick().command.action, 'send');
});

test('X2/X4 compensating the same SHA twice executes four distinct Git effects', () => {
  const d = driver({ authorizations: [{ ...input.authorizations[0], actions: ['send','checkout','restore'] }] });
  d.observation.ref = original;
  const first = d.tick().command;
  d.observation.ref = detached;
  const compensate = d.tick({ session: 'missing' }).command;
  d.observation.ref = original;
  d.tick({ session: 'missing' });
  d.run.authorizations.push(input.authorizations[0]);
  const second = d.tick().command;
  d.observation.ref = detached;
  d.tick();
  d.advance(120000);
  d.tick({}, release(d));
  const final = d.tick().command;
  assert.equal(new Set([first, compensate, second, final].map(c => c.operationId)).size, 4);
});

for (const session of ['idle','missing']) test('X3 release bound to attempt and retry window: ' + session, () => {
  const d = driver({ timeouts: { ack: 5 } });
  d.tick();
  const old = release(d);
  d.advance(5);
  assert.equal(d.tick().command.action, 'send');
  d.advance(1);
  assert.equal(d.tick({ session }, release(d)).run.result, null);
  d.advance(4);
  assert.equal(d.tick({ session }, old).run.result, null);
  assert.equal(d.tick({ session }, release(d)).run.result, 'aborted');
});

test('V1 create after loss of confirmed session has a fresh operationId', () => {
  const d = driver();
  d.observation.ref = original;
  const first = d.tick({ session:'missing' }).command;
  assert.equal(d.tick().command.action, 'checkout');
  assert.notEqual(d.tick({ session:'missing' }).command.operationId, first.operationId);
});

for (const phase of ['review','correction']) test('V2/V3 deny compensates from ' + phase, () => {
  const d = awaiting(phase);
  d.run.authorizations.push({ ...input.authorizations[0], actions:['deny'] });
  const decision = { ...release(d), action:'deny', reason:'permission-denied' };
  assert.equal(d.tick({}, decision).run.result, 'denied');
  d.observation.ref = detached;
  assert.equal(d.tick().command.action, 'restore');
});

test('deny from await-authorization preserves historical grants and evidence', () => {
  const d = driver({authorizations:[{ ...input.authorizations[0], actions:['deny'] }]});
  assert.equal(d.tick().run.state, 'await-authorization');
  assert.equal(d.tick({}, { ...release(d), action:'deny', reason:'permission-denied' }).run.result, 'denied');
});

for (const action of ['checkout','restore']) test('V5/V6 failed ' + action + ' produces actionable terminal', () => {
  const d = driver();
  d.observation.ref = original;
  d.tick();
  if (action === 'restore') {
    d.observation.ref = detached;
    d.tick();
    d.reply('approved');
    d.tick();
  }
  const outcome = d.tick({effect:receipt(d, action === 'checkout' ? 'failed' : 'refused')});
  assert.equal(outcome.run.result, 'conflict');
  assert.equal(outcome.command, null);
});

test('V7 new occupation restores its own base and preserves first historical ref', () => {
  const d = secondReview([]);
  d.tick();
  d.observation.ref = original;
  d.tick();
  const external = {name:'user-branch', sha:'e'.repeat(40)};
  d.observation.ref = external;
  d.run.authorizations.push(nextGrant);
  assert.equal(d.tick().command.action, 'checkout');
  d.observation.ref = nextRef;
  d.tick();
  d.reply('approved');
  assert.deepEqual(d.tick().command.target, external);
  assert.deepEqual(d.run.originalReviewerRef, original);
});

test('V11 global and attempt budgets are bounded before dispatch', () => {
  for (const options of [{ globalTimeoutMs:0 }, { globalTimeoutMs:Number.MAX_SAFE_INTEGER },
    { timeouts:{review:Number.MAX_SAFE_INTEGER} }]) assert.throws(() => start({...input,...options}), TypeError);
  const d = driver({ globalTimeoutMs:8,timeouts:{ack:5} });
  d.tick();
  d.advance(5);
  assert.equal(d.tick().diagnostic, 'global-window-insufficient');
  d.advance(3);
  assert.equal(d.tick({}, {...release(d), action:'close', reason:'global-timeout'}).run.result, 'aborted');
});

for (const field of ['provider','model','contentDigest']) test('V16 retry with changed ' + field + ' fails closed', () => {
  const d = driver();
  d.tick();
  d.advance(120000);
  assert.equal(d.tick({[field]:'changed'}).run.result, 'conflict');
});

for (const invalid of ['evidence','dirty']) test('V17/V18 rejected reply deduplicated and releasable: ' + invalid, () => {
  const d = driver();
  d.tick();
  d.observation.clean = invalid !== 'dirty';
  const extra = invalid === 'dirty' ? {} : {evidence:null};
  assert.equal(d.reply('approved', extra).diagnostic, 'reply-rejected');
  d.reply('approved', extra);
  assert.equal(d.run.evidence.filter(e=>e.kind==='reply-rejected').length,1);
  d.advance(120000);
  assert.equal(d.tick({},release(d)).run.result,'aborted');
});

test('lineage carries absolute cycle and parent evidence but no grants', () => {
  const lineage = {parentRunId:'previous', firstCycle:4, parentEvidenceRefs:['fixture-parent']};
  const d = driver({lineage,maxCycles:1});
  assert.equal(d.run.cycle,4);
  d.tick(); d.reply('changes');
  assert.equal(d.run.result,'exhausted');
  assert.deepEqual(d.run.lineage,lineage);
  assert.throws(()=>start({...input,lineage:{...lineage,parentRunId:input.runId}}),TypeError);
});

test('validate frozen checkpoint and closed correlated receipt before dispatch', () => {
  const d = driver();
  const obs = {...d.observation,...actor,now:0,messageId:d.run.messageId};
  assert.throws(()=>step({...d.run, extra:true},obs),TypeError);
  assert.throws(()=>step({...d.run, timeouts:null},obs),TypeError);
  d.tick();
  for (const extra of [{ extra:true },{ status:'ok' },{ operationId:'foreign' },{ fingerprint:'foreign' }])
    assert.equal(d.tick({effect:receipt(d,'unknown',extra)}).diagnostic,'invalid-effect-receipt');
  assert.throws(()=>step({...d.run,pending:{...d.run.pending,action:'create'}},obs),TypeError);
});

test('driver CAS commits one generation before dispatch and deduplicates replay after crash', () => {
  const d = driver();
  const snapshot = structuredClone(d.run);
  const obs = {...d.observation,...actor,now:0,messageId:snapshot.messageId};
  const a = step(snapshot,obs), b = step(snapshot,{...obs,model:'other'});
  assert.equal(a.command.operationId,b.command.operationId);
  assert.notEqual(a.command.fingerprint,b.command.fingerprint);
  let stored = snapshot;
  const receipts = new Map();
  function commit(expected, next) {
    if (stored !== expected) return false;
    stored = JSON.parse(JSON.stringify(next.run));
    return true;
  }
  function execute(command) {
    if (receipts.has(command.operationId)) {
      assert.equal(receipts.get(command.operationId),command.fingerprint);
      return false;
    }
    receipts.set(command.operationId,command.fingerprint);
    return true;
  }
  assert.ok(commit(snapshot,a));
  assert.equal(commit(snapshot,b),false);
  assert.ok(execute(a.command));
  assert.equal(execute(stored.pending.command),false);
  assert.throws(()=>execute(b.command));
});

test('unknown checkout at target cannot be inferred applied; exhausted retry hands off', () => {
  const d = driver();
  d.observation.ref = original;
  const first = d.tick().command;
  d.advance(120000);
  assert.deepEqual(d.tick().command,first);
  d.advance(120000);
  const end = d.tick({ref:detached,effect:receipt(d,'unknown')});
  assert.equal(end.command,null);
  assert.equal(end.run.result,'conflict');
});

test('awaiting correction permission releases the reviewer and permits explicit denial', () => {
  const d = driver({authorizations:[
    {...input.authorizations[0],actions:['send'],expiresAt:10}, {...input.authorizations[0],actions:['checkout','restore','deny']},
  ]});
  d.tick({ref:original});
  d.observation.ref = detached;
  d.tick();
  d.reply('changes');
  d.advance(10);
  d.tick({ref:{name:'topic',sha}});
  assert.equal(d.run.sessionId,actor.sessionId);
  assert.equal(d.tick().command.action,'restore');
  d.tick({ref:original});
  assert.equal(d.run.sessionId,input.corrector.sessionId);
  assert.equal(d.tick({}, {...release(d),action:'deny',reason:'permission-denied'}).run.result,'denied');
});

test('grant arriving while cleanup was blocked cannot skip the compensation', () => {
  const d = secondReview([]);
  d.tick({clean:false});
  d.run.authorizations.push(nextGrant);
  assert.equal(d.tick().command.action,'restore');
});

test('checkpoint rejects impossible terminal, sent without deadline, and phase/ownership corruption', () => {
  const d = driver(); d.tick();
  for (const change of [{state:'done'}, {deadline:null},{checkedOutRef:detached,occupationRef:null},
    {globalDeadline:null},{generation:0},{evidence:[{kind:'invented',cycle:1}]}])
    assert.throws(()=>step({...d.run,...change},{now:1}),/checkpoint/);
});

test('global close cannot automatically restore an uncertain send', () => {
  const d = driver({globalTimeoutMs:200000});
  d.tick({ref:original});
  d.observation.ref = detached;
  d.tick(); d.advance(200000);
  const result = d.tick({effect:receipt(d,'unknown')},{...release(d),action:'close',reason:'global-timeout'});
  assert.equal(result.command,null);
  assert.equal(result.run.result,'conflict');
  assert.deepEqual(result.run.checkedOutRef,detached);
});

for (const action of ['send','create','checkout','restore']) test('equivalent retry survives restart: ' + action, () => {
  const d = driver();
  if (action === 'create') d.observation.session = 'missing';
  if (['checkout','restore'].includes(action)) d.observation.ref = original;
  if (action === 'restore') {
    d.tick();
    d.observation.ref = detached;
    d.tick();
    d.reply('approved');
  }
  const first = d.tick().command;
  d.advance(120000);
  const retry = d.tick().command;
  assert.equal(first.action,action);
  assert.deepEqual(first,retry);
  assert.equal(d.run.attempt,2);
});

test('a fenced undelivered send with changed content is a distinct bounded effect', () => {
  const d = driver();
  const first = d.tick().command;
  d.advance(120000);
  const withdrawn = () => receipt(d,'refused',{reason:'withdrawn-before-dispatch'});
  const retry = d.tick({effect:withdrawn(),contentDigest:'fixture-revised'}).command;
  assert.equal(retry?.generation,first.generation + 1);
  assert.notEqual(retry.fingerprint,first.fingerprint);
  assert.equal(d.run.attempt,2);
  d.advance(120000);
  assert.equal(d.tick({effect:withdrawn(),contentDigest:'fixture-third'}).command,null);
});

test('uncertain checkout observed at its target is never adopted on restart', () => {
  const d = driver(); d.tick({ref:original});
  const r = d.tick({ref:detached,effect:receipt(d,'unknown')});
  assert.equal(r.command,null);
  assert.equal(r.run.result,'conflict');
  assert.equal(r.run.checkedOutRef,null);
});

test('terminal grant denial rejects a late final with diagnostic and preserves verdict', () => {
  const d = driver({authorizations:[{...input.authorizations[0],actions:['deny']}]});
  d.tick();
  assert.equal(d.tick({}, {...release(d),action:'deny',reason:'free text'}).run.result,null);
  d.tick({}, {...release(d),action:'deny',reason:'permission-denied'});
  assert.equal(d.reply('approved').diagnostic,'late-after-close');
  assert.equal(d.run.result,'denied');
});

test('an expired restore grant cannot compensate after effective workspace permission is lost', () => {
  const d = driver({authorizations:[{...input.authorizations[0],actions:['checkout','send']},
    {...input.authorizations[0],actions:['restore'],expiresAt:10}]});
  d.tick({ref:original}); d.observation.ref = detached; d.tick(); d.reply('approved');
  d.advance(10);
  assert.equal(d.tick({canExecute:false}).command,null);
  d.advance(24*60*60_000);
  assert.equal(d.tick({canExecute:false}).diagnostic,'restore-precondition');
  assert.equal(d.run.result,'conflict');
});

test('a confirmed drained inbox can close on replay of an already rejected event', () => {
  const d = driver();
  d.tick();
  const reply = {runId:'run',sessionId:'review',cycle:1,sha,messageId:d.run.messageId,id:'bad',kind:'approved'};
  assert.equal(d.tick({delivery:'received',reply}).diagnostic,'reply-rejected');
  d.advance(120000);
  assert.equal(d.tick({delivery:'received',reply},release(d)).run.result,null);
  assert.equal(d.tick({delivery:'received',reply,inboxDrained:true},release(d)).run.result,'aborted');
});

test('post-close reply cannot starve cleanup or restore a terminal verdict', () => {
  const d = awaiting('review');
  d.advance(10);
  d.tick({},release(d));
  const r = d.reply('approved');
  assert.equal(r.run.result,'aborted');
  assert.equal(r.command?.action,'restore');
});

test('reservation binds the initial SHA and rejects impossible resumed command state', () => {
  assert.notEqual(start(input).configDigest,start({...input,sha:nextSha}).configDigest);
  const d = driver(); d.tick();
  assert.throws(()=>step({...d.run,state:'ready'},{now:1}),/checkpoint/);
  assert.throws(()=>step({...d.run,pending:{...d.run.pending,retryAt:-1}},{now:1}),/checkpoint/);
});

test('contradictory applied create and missing session cannot create indefinitely', () => {
  const d = driver(); d.tick({session:'missing'});
  const r = d.tick({session:'missing',effect:receipt(d,'applied')});
  assert.equal(r.command,null);
  assert.equal(r.run.result,'conflict');
});

test('global deadline escalates even while a third party has moved the branch', () => {
  const d = driver({globalTimeoutMs:12,timeouts:{ack:5}});
  d.tick(); d.advance(12);
  assert.equal(d.tick({sha:nextSha,session:'active',delivery:'unknown'}).diagnostic,'global-timeout');
});

test('restart refuses a backward clock without moving either deadline', () => {
  const d = driver(); d.advance(100); d.tick();
  const prior = structuredClone(d.run);
  const r = step(prior,{...d.observation,...actor,now:99,messageId:prior.messageId});
  assert.equal(r.diagnostic,'clock-regressed');
  assert.deepEqual(r.run,prior);
});

test('per-message inbox cursor does not suppress a new session event with the same local id', () => {
  const d = driver(); d.tick();
  d.reply('changes',{id:'1'}); d.tick();
  assert.equal(d.reply('ack',{id:'1'}).diagnostic,'acknowledged');
});

test('close with incomplete observation cannot emit a non-serializable audit record', () => {
  const d = driver({authorizations:[{...input.authorizations[0],actions:['close']}]});
  d.tick();
  const r = d.tick({session:undefined,delivery:undefined},{...release(d),action:'close',reason:'owner-stop'});
  assert.equal(r.diagnostic,'incompatible-observation');
  assert.deepEqual(JSON.parse(JSON.stringify(r.run)),r.run);
});

test('stale verdict after confirmed restoration is explicitly diagnosed', () => {
  const d = driver(); d.tick(); d.reply('approved');
  assert.equal(d.tick({sha:nextSha}).diagnostic,'stale');
});

test('a nonpersistent qualifier cannot turn into an unrestricted grant after restart', () => {
  for (const restriction of [{onlyRole:undefined},{expiresAt:undefined}])
    assert.throws(()=>start({...input,authorizations:[{...input.authorizations[0],...restriction}]}),TypeError);
});

test('malformed terminal evidence fails validation even after a JSON round trip', () => {
  const d = awaiting('review');
  d.advance(10); d.tick({},release(d));
  d.run.evidence.at(-1).delivery = 'invented';
  assert.throws(()=>step(JSON.parse(JSON.stringify(d.run)),{now:10}),/checkpoint/);
});

test('wrong corrector ref ends the run and allows cleanup of its confirmed review checkout', () => {
  const d = driver(); d.tick({ref:original}); d.observation.ref = detached;
  d.tick(); d.reply('changes');
  assert.equal(d.tick().run.result,'conflict');
  assert.equal(d.tick().command.action,'restore');
});

test('superseded review with unacceptable evidence is recorded as rejected before closure', () => {
  const d = awaiting('review');
  d.observation.sha = nextSha;
  d.observation.clean = false;
  assert.equal(d.reply('approved',{id:'dirty-final'}).diagnostic,'reply-rejected');
  assert.equal(d.run.result,null);
});

test('a fresh rejected event cannot starve a close on a verified drained inbox', () => {
  const d = awaiting('review');
  d.advance(10);
  const reply = {messageId:d.run.messageId,runId:'run',sessionId:'review',cycle:1,sha,id:'fresh',kind:'approved'};
  const result = d.tick({delivery:'received',reply,inboxDrained:true},release(d));
  assert.deepEqual(result.run.evidence.slice(-2).map(e=>e.kind),['reply-rejected','aborted']);
});

function replaceWithdrawnCheckout(cycle) {
  const d = cycle === 1 ? driver() : secondReview(nextGrant.actions);
  if (cycle === 1) d.observation.ref = original;
  const first = d.tick().command;
  const withdrawn = receipt(d,'refused',{reason:'withdrawn-before-dispatch'});
  const second = d.tick({effect:withdrawn}).command;
  assert.equal(second.action,'checkout');
  assert.notEqual(first.operationId,second.operationId);
  assert.deepEqual(first.target,second.target);
  return d;
}

for (const cycle of [1,2]) test('E1 replacement checkout visible before receipt, cycle ' + cycle, () => {
  const d = replaceWithdrawnCheckout(cycle);
  const pending = structuredClone(d.run.pending);
  const confirmed = structuredClone(d.run.checkedOutRef);
  d.observation.ref = pending.target;
  const early = d.tick({effect:undefined});
  assert.equal(early.diagnostic,'await-reconciliation');
  assert.equal(early.command,null);
  assert.deepEqual(d.run.pending,pending);
  assert.deepEqual(d.run.checkedOutRef,confirmed);
  const receiptCheckpoint = structuredClone(d.run);
  const poll = step(receiptCheckpoint,{...d.observation,...actor,now:0,messageId:d.run.messageId});
  const send = d.tick({effect:receipt(d,'applied')}).command;
  assert.equal(send.action,'send');
  assert.deepEqual(d.run.checkedOutRef,pending.target);
  // A stale polling writer cannot overwrite the winner at the CAS boundary.
  let stored = receiptCheckpoint;
  function commit(expected, next) {
    if (stored !== expected) return false;
    stored = next;
    return true;
  }
  assert.ok(commit(receiptCheckpoint,d.run));
  assert.equal(poll.command,null);
  assert.equal(commit(receiptCheckpoint,poll.run),false);
  assert.equal(stored.pending.operationId,send.operationId);
  d.reply('approved');
  assert.deepEqual(d.tick().command.target,original);
});

test('E1 wrong workspace or old receipt cannot confirm a replacement', () => {
  const d = replaceWithdrawnCheckout(1);
  d.observation.ref = detached;
  const pending = structuredClone(d.run.pending);
  assert.equal(d.tick({workspaceId:'foreign'}).diagnostic,'incompatible-observation');
  assert.equal(d.tick({effect:receipt(d,'applied',{operationId:'withdrawn'})}).diagnostic,'invalid-effect-receipt');
  assert.deepEqual(d.run.pending,pending);
  assert.equal(d.run.checkedOutRef,null);
  assert.equal(d.tick({effect:receipt(d,'unknown')}).run.state,'handoff');
});

test('E1 receipt wait is bounded and never reissues checkout at the observed target', () => {
  const d = replaceWithdrawnCheckout(1);
  d.observation.ref = detached;
  assert.equal(d.tick({effect:undefined}).diagnostic,'await-reconciliation');
  d.advance(d.run.timeouts.ack);
  const end = d.tick({effect:undefined});
  assert.equal(end.run.state,'handoff');
  assert.equal(end.command,null);
});

test('E1 withdrawn target observed during checkout towards a different target needs handoff', () => {
  const actions = ['checkout','send','restore'];
  const d = driver({authorizations:[{...input.authorizations[0],actions}]});
  d.tick({ref:original});
  d.tick({ref:original,session:'missing'});
  d.tick(); // Review from an external branch already pointing to the requested SHA.
  d.reply('changes');
  d.tick();
  d.observation.sha = nextSha;
  d.observation.ref = {name:'topic',sha:nextSha};
  d.reply('corrected',{newSha:nextSha});
  d.run.authorizations.push(nextGrant);
  d.observation.ref = {name:'topic',sha};
  assert.deepEqual(d.tick().command.target,nextRef);
  const late = d.tick({ref:detached,effect:undefined});
  assert.equal(late.diagnostic,'restore-ref-conflict');
  assert.equal(late.command,null);
});

const hour = 3_600_000;
function expiringCheckout() {
  const d = driver({authorizations:[
    {...input.authorizations[0],actions:['checkout','send','create'],expiresAt:hour},
    {...input.authorizations[0],actions:['restore'],expiresAt:hour},
  ]});
  assert.equal(d.tick({ref:original}).command.action,'checkout');
  d.observation.ref = detached;
  assert.equal(d.tick().command.action,'send');
  return d;
}

for (const verdict of ['approved','stale','aborted']) test('E2 exact compensation after expiry: ' + verdict, () => {
  const d = expiringCheckout();
  d.reply('ack');
  d.advance(verdict === 'aborted' ? 24*hour : 70*60_000);
  if (verdict === 'stale') d.observation.sha = nextSha;
  if (verdict === 'aborted') d.tick({}, {...release(d),action:'close',reason:'global-timeout'});
  else d.reply('approved',{id:'final'});
  assert.equal(d.run.result,verdict);
  const restore = d.tick().command;
  assert.equal(restore?.action,'restore');
  assert.equal(restore.sha,sha);
  assert.deepEqual(restore.expectedRef,detached);
  assert.deepEqual(restore.target,original);
  assert.equal(d.tick({ref:original}).run.state,'done');
  assert.equal(d.run.result,verdict);
});

test('E2 expired authority cannot acquire, create, send or restore a changed ref', () => {
  const grant = {...input.authorizations[0],expiresAt:hour};
  for (const overrides of [{ref:original},{session:'missing'},{}]) {
    const d = driver({authorizations:[grant]});
    d.advance(hour);
    assert.equal(d.tick(overrides).run.state,'await-authorization');
  }
  const missing = driver({authorizations:[{...grant,actions:['checkout','send']}]});
  assert.equal(missing.tick({ref:original}).command,null);
  const d = expiringCheckout();
  d.advance(hour);
  d.reply('approved');
  const conflict = d.tick({ref:{name:'someone-else',sha}});
  assert.equal(conflict.diagnostic,'restore-ref-conflict');
  assert.equal(conflict.command,null);
});

test('E2 reacquisition captures its new base and cannot borrow expired restore authority', () => {
  const d = secondReview([]);
  d.tick();
  d.tick({ref:original});
  const newBase = {name:'another-base',sha:original.sha};
  d.observation.ref = newBase;
  d.run.authorizations.push({...nextGrant,actions:['checkout','send']});
  assert.equal(d.tick().command,null);
  d.run.authorizations.push({...nextGrant,actions:['restore'],expiresAt:hour});
  assert.equal(d.tick().command.action,'checkout');
  d.observation.ref = nextRef;
  d.advance(hour);
  // Receipt arrives after expiry. The pre-authorized compensation releases this occupation.
  assert.equal(d.tick({effect:receipt(d,'applied')}).command.action,'send');
  d.reply('approved',{id:'final'});
  const restore = d.tick().command;
  assert.equal(restore?.sha,nextSha);
  assert.deepEqual(restore.target,newBase);
  assert.deepEqual(d.run.originalReviewerRef,original);
});

test('E2 losing the historical restore grant cannot authorize a compensating command', () => {
  const d = expiringCheckout();
  d.advance(hour);
  d.reply('approved');
  // A damaged grant ledger retains only the grant for a different revision.
  d.run.authorizations.splice(1,1,{...nextGrant,actions:['restore']});
  const denied = d.tick();
  assert.equal(denied.command,null);
  assert.equal(denied.diagnostic,'restore-precondition');
});
