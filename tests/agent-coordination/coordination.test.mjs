import test from 'node:test';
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
    tick(overrides = {}) {
      const party = run.phase === 'correction' ? input.corrector : actor;
      const result = step(JSON.parse(JSON.stringify(run)), {
        ...party, ...observation, ...overrides, now, messageId: run.messageId,
      });
      run = result.run;
      return result;
    },
    reply(kind, extra = {}) {
      return this.tick({ delivery: 'received', reply: {
        runId: run.runId, sha, cycle: run.cycle, messageId: run.messageId,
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
