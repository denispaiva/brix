// Public, side-effect-free checkpoint and driver protocol.
const version = 'agent-coordination.v1';
const ackWindow = 120_000;
const windows = { review: 900_000, correction: 1_800_000 };
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const exactSha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const validRef = ref => ref && exactSha(ref.sha) && (ref.name === null || token(ref.name));
const sameRef = (a, b) => a?.name === b?.name && a?.sha === b?.sha;

function party(input) {
  const { workspaceId, sessionId, role } = input ?? {};
  if (![workspaceId, sessionId, role].every(token)) throw new TypeError('invalid participant');
  return { workspaceId, sessionId, role };
}

function address(run) {
  const actor = run.phase === 'correction' ? run.corrector : run.reviewer;
  Object.assign(run, actor);
  run.messageId = JSON.stringify([run.runId, run.sha, run.cycle, run.phase, actor.sessionId]);
  run.pending = null;
  run.deadline = null;
  run.state = 'ready';
}

export function start({ runId, repository, task, branch, sha, pr = null, reviewer, corrector,
  authorizations, maxCycles = 3 }) {
  if (![runId, repository, task, branch].every(token) || !exactSha(sha) ||
      !Number.isSafeInteger(maxCycles) || maxCycles < 1 || !Array.isArray(authorizations) ||
      !(pr === null || token(pr))) throw new TypeError('invalid coordination request');
  const run = { version, runId, repository, task, branch, sha, pr, maxCycles,
    reviewer: party(reviewer), corrector: party(corrector), authorizations: structuredClone(authorizations),
    phase: 'review', cycle: 1, result: null, lastMessageProcessed: null, evidence: [],
    originalReviewerRef: null, checkedOutRef: null, provider: null, model: null };
  address(run);
  return run;
}

// v1 grants cover one immutable run configuration and exact revision. Reject
// unknown qualifiers instead of accidentally interpreting a narrower grant as broad.
const grantFields = new Set(['runId', 'repository', 'task', 'sha', 'authority', 'actions']);
function allowed(run, action) {
  return run.authorizations.some(grant => grant?.runId === run.runId && grant.sha === run.sha &&
    grant.repository === run.repository && grant.task === run.task && token(grant.authority) &&
    Object.keys(grant).every(field => grantFields.has(field)) && Array.isArray(grant.actions) && grant.actions.includes(action));
}

// Caller commits the returned checkpoint by compare-and-swap before dispatch.
// Driver rechecks these same predicates at execution and deduplicates operationId.
export function step(checkpoint, obs) {
  if (checkpoint.version !== version || !Number.isSafeInteger(obs.now) || obs.now < 0)
    throw new TypeError('invalid checkpoint version or clock');
  const run = structuredClone(checkpoint);
  const outcome = (diagnostic, command = null) => ({ run, diagnostic, command });
  if (obs.version !== version || obs.compatible !== true || obs.repository !== run.repository ||
      obs.workspaceId !== run.workspaceId || obs.sessionId !== run.sessionId ||
      obs.messageId !== run.messageId || obs.branch !== run.branch || !exactSha(obs.sha)) return outcome('incompatible-observation');

  const reply = obs.reply;
  const valid = obs.delivery === 'received' && reply && reply.messageId === run.messageId &&
    reply.runId === run.runId && reply.sessionId === run.sessionId && reply.cycle === run.cycle &&
    reply.sha === run.sha && token(reply.id) && reply.id !== run.lastMessageProcessed;
  const correctedRevision = valid && run.phase === 'correction' && !run.result &&
    ['sent', 'acknowledged'].includes(run.state) && reply.kind === 'corrected' &&
    reply.newSha === obs.sha && obs.ref?.sha === obs.sha && obs.ref.name === run.branch &&
    obs.clean === true && obs.operation === 'none' && token(reply.evidence);
  if (obs.sha !== run.sha && !correctedRevision && run.result !== 'stale') {
    if (!run.result && run.phase === 'correction' && ['sent', 'acknowledged'].includes(run.state) &&
        obs.now < run.deadline) return outcome('await-correction-evidence');
    run.result = 'stale';
    run.state = run.checkedOutRef ? 'restoring' : 'done';
    run.phase = 'review';
    Object.assign(run, run.reviewer);
    return outcome('revision-changed');
  }
  const safe = obs.clean === true && obs.operation === 'none' && obs.canExecute === true &&
    obs.extraCost === 0 && validRef(obs.ref);
  function issue(action, target = null) {
    if (!safe || !allowed(run, action) ||
        obs.session !== (action === 'create' ? 'missing' : 'idle')) return outcome('precondition');
    const operationId = JSON.stringify([run.messageId, action]);
    const pending = run.pending;
    if (pending?.operationId === operationId) {
      if (obs.now < pending.retryAt || pending.attempts >= 2) return outcome('await-reconciliation');
    }
    const command = { version, action, operationId, target, runId: run.runId, repository: run.repository,
      task: run.task, pr: run.pr, sha: run.sha, branch: run.branch, role: run.role, phase: run.phase,
      workspaceId: run.workspaceId, sessionId: run.sessionId, messageId: run.messageId,
      cycle: run.cycle, observedSha: obs.sha, expectedRef: { name: obs.ref.name, sha: obs.ref.sha }, extraCostLimit: 0 };
    run.pending = { operationId, action, attempts: pending?.operationId === operationId ? pending.attempts + 1 : 1,
      retryAt: obs.now + ackWindow };
    return outcome('dispatch', command);
  }

  if (run.result) {
    if (!run.checkedOutRef || sameRef(obs.ref, run.originalReviewerRef)) {
      run.state = 'done';
      run.checkedOutRef = null;
      return outcome('complete');
    }
    if (!sameRef(obs.ref, run.checkedOutRef)) return outcome('restore-ref-conflict');
    return issue('restore', run.originalReviewerRef);
  }
  if (run.state === 'ready') {
    if (!safe || !allowed(run, 'send')) return outcome('precondition');
    if (obs.session === 'missing') return issue('create');
    if (obs.session !== 'idle') return outcome('session-unavailable');
    if (!token(obs.model) || !token(obs.provider)) return outcome('unobserved-model');
    run.model = obs.model;
    run.provider = obs.provider;
    if (run.phase === 'review') {
      run.originalReviewerRef ??= { name: obs.ref.name, sha: obs.ref.sha };
      if (obs.ref.sha !== run.sha) {
        if (!sameRef(obs.ref, run.originalReviewerRef) && !sameRef(obs.ref, run.checkedOutRef)) return outcome('reviewer-ref-conflict');
        if (!allowed(run, 'restore')) return outcome('restore-permission-required');
        const target = { name: null, sha: run.sha };
        const result = issue('checkout', target);
        if (result.command) run.checkedOutRef = target;
        return result;
      }
    }
    if (obs.ref.sha !== run.sha || (run.phase === 'correction' && obs.ref.name !== run.branch))
      return outcome('ref-conflict');
    const sent = issue('send');
    if (sent.command) {
      run.state = 'sent';
      run.sentRef = { name: obs.ref.name, sha: obs.ref.sha };
      run.deadline = obs.now + ackWindow;
    }
    return sent;
  }
  if (valid && reply.kind === 'ack' && run.state === 'sent') {
    run.lastMessageProcessed = reply.id;
    run.state = 'acknowledged';
    run.deadline = obs.now + windows[run.phase];
    return outcome('acknowledged');
  }
  if (valid && reply.kind === 'corrected' && reply.newSha !== undefined && reply.newSha !== obs.sha)
    return outcome('revision-mismatch');
  const kinds = run.phase === 'review' ? ['approved', 'changes'] : ['corrected'];
  if (valid && kinds.includes(reply.kind) && token(reply.evidence) && obs.clean === true &&
      obs.operation === 'none' && obs.ref?.sha === obs.sha && token(obs.provider) && token(obs.model)) {
    run.provider = obs.provider;
    run.model = obs.model;
    run.lastMessageProcessed = reply.id;
    run.evidence.push({ sha: run.sha, cycle: run.cycle, kind: reply.kind, ref: reply.evidence,
      id: reply.id, messageId: run.messageId, provider: run.provider, model: run.model });
    if (reply.kind === 'approved') run.result = 'approved';
    else if (reply.kind === 'changes' && run.cycle === run.maxCycles) run.result = 'exhausted';
    if (run.result) {
      run.state = run.checkedOutRef ? 'restoring' : 'done';
      return outcome(run.result);
    }
    if (run.phase === 'correction') {
      run.sha = obs.sha;
      run.cycle++;
      run.phase = 'review';
    } else run.phase = 'correction';
    address(run);
    return outcome('next-phase');
  }
  if (obs.now < run.deadline) return outcome('waiting');
  if (run.state === 'sent' && obs.delivery === 'absent' && sameRef(obs.ref, run.sentRef))
    return issue('send');
  return outcome('timeout');
}
