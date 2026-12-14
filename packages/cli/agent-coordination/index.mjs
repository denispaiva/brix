// Pure planner. The adapter owns the atomic checkpoint/outbox and authenticated observations.
import { version, defaults, day, id, shaId, integer, clock, ref, same, refs, digest, config,
  participant, validGrants, validLineage, commandFor, validateCheckpoint, validReceipt } from './protocol.mjs';

function address(run, phase) {
  run.phase = phase;
  Object.assign(run, phase === 'review' ? run.reviewer : run.corrector);
  const messageId = JSON.stringify([run.runId,run.sha,run.cycle,phase,run.sessionId]);
  if (run.messageId !== messageId) run.lastMessageProcessed = null;
  run.messageId = messageId;
  run.pending = null;
  run.withdrawnSend = false;
  run.attempt = 0;
  run.deadline = null;
  run.state = 'ready';
}

export function start({ runId, repository, task, branch, sha, pr = null, reviewer, corrector,
  authorizations, maxCycles = 3, timeouts = {}, globalTimeoutMs = day, lineage = null }) {
  if (![runId,repository,task,branch].every(id) || !shaId(sha) || !(pr === null || id(pr)) ||
      !participant(reviewer) || !participant(corrector) || !integer(maxCycles,1,3) ||
      !validGrants(authorizations) || !validLineage(lineage,runId,maxCycles) ||
      !timeouts || Object.getPrototypeOf(timeouts) !== Object.prototype ||
      Reflect.ownKeys(timeouts).some(key=>!Object.hasOwn(defaults,key)))
    throw new TypeError('invalid coordination request');
  const run = structuredClone({ version, schema:1, runId, repository, task, branch, sha, initialSha:sha, pr,
    maxCycles, lineage, timeouts:{...defaults,...timeouts}, globalTimeoutMs, globalDeadline:null, lastObservedAt:null,
    reviewer, corrector, authorizations, cycle:lineage?.firstCycle ?? 1, generation:0,
    result:null, lastMessageProcessed:null, evidence:[], originalReviewerRef:null, occupationRef:null,
    checkedOutRef:null, withdrawnTarget:null, resumePhase:null, provider:null, model:null });
  address(run,'review');
  run.configDigest = digest(config(run));
  validateCheckpoint(run);
  return run;
}

const grantFields = new Set(['runId','repository','task','sha','authority','actions','expiresAt']);
function covers(g, run, action, sha) {
  return g.runId === run.runId && g.sha === sha && g.repository === run.repository && g.task === run.task &&
    Object.keys(g).every(key=>grantFields.has(key)) && g.actions.includes(action);
}

function allowed(run, action, now, sha = run.sha) {
  return run.authorizations.some(g=>covers(g,run,action,sha) &&
    (!Object.hasOwn(g,'expiresAt') || now < g.expiresAt));
}

export function step(checkpoint, obs, decision) {
  validateCheckpoint(checkpoint);
  if (!clock(obs?.now)) throw new TypeError('invalid clock');
  const run = structuredClone(checkpoint);
  const out = (diagnostic,command = null) => ({run,diagnostic,command});
  if (obs.version !== version || obs.compatible !== true || obs.repository !== run.repository ||
      obs.branch !== run.branch || obs.workspaceId !== run.workspaceId || obs.sessionId !== run.sessionId ||
      obs.messageId !== run.messageId || !shaId(obs.sha) ||
      !['idle','missing','active','running','unknown'].includes(obs.session) ||
      !['received','absent','unknown'].includes(obs.delivery)) return out('incompatible-observation');
  const now = obs.now;
  if (run.lastObservedAt !== null && now < run.lastObservedAt) return out('clock-regressed');
  run.lastObservedAt = now;
  run.globalDeadline ??= now + run.globalTimeoutMs;
  const expired = now >= run.globalDeadline;
  const free = ['idle','missing'].includes(obs.session);
  const safe = obs.clean === true && obs.operation === 'none' && obs.extraCost === 0 &&
    obs.canExecute === true && ref(obs.ref);
  const awaiting = ['sent','acknowledged'].includes(run.state);
  function record(kind, details) {
    run.evidence.push({kind,cycle:run.cycle,messageId:run.messageId,sha:run.sha,phase:run.phase,
      workspaceId:run.workspaceId,sessionId:run.sessionId,...details});
  }
  function finish(result) {
    address(run,'review');
    run.resumePhase = null;
    run.result = result;
    run.state = run.checkedOutRef ? 'restoring' : 'done';
    return out(result);
  }
  function handoff(reason) {
    record('handoff',{reason,operationId:run.pending?.operationId ?? null,priorResult:run.result});
    run.result = 'conflict';
    run.state = 'handoff';
    return out(reason);
  }
  if (run.state === 'handoff') return out(obs.reply ? 'late-after-close' : run.evidence.at(-1).reason);

  // A backend receipt identifies the effect. Merely observing its target is ambiguous.
  const p = run.pending;
  if (obs.effect !== undefined && !validReceipt(obs.effect,p)) return out('invalid-effect-receipt');
  const status = obs.effect?.status ?? 'unknown';
  if (p && status !== 'unknown') {
    if (status === 'applied') {
      if (p.action === 'create' && obs.session === 'missing') return handoff('session-receipt-conflict');
      if (p.action === 'checkout') {
        if (!same(obs.ref,p.target)) return handoff('reviewer-ref-conflict');
        run.checkedOutRef = p.target;
        run.withdrawnTarget = null;
      }
      if (p.action === 'restore') {
        if (!same(obs.ref,p.target)) return handoff('restore-ref-conflict');
        run.checkedOutRef = null;
        run.occupationRef = null;
      }
    } else if (obs.effect.reason === 'withdrawn-before-dispatch') {
      if (p.action === 'checkout') run.withdrawnTarget = p.target;
      if (p.action === 'send') run.withdrawnSend = true;
    } else {
      if (p.action === 'restore') return handoff('restore-' + status);
      record('effect-' + status,{operationId:p.operationId});
      return finish('conflict');
    }
    run.pending = null;
  }
  const atWithdrawnTarget = run.phase === 'review' && same(obs.ref,run.withdrawnTarget);
  if (atWithdrawnTarget) {
    const source = run.checkedOutRef ?? run.occupationRef;
    if (run.pending?.action !== 'checkout' || obs.effect !== undefined || !safe || obs.session !== 'idle' ||
        !source || obs.ref.name !== null || obs.ref.sha !== run.sha || obs.sha !== run.sha)
      return handoff('restore-ref-conflict');
    // Compare the whole replacement descriptor using the trusted ref from before dispatch.
    const replacement = commandFor(run,{...obs,ref:source},'checkout',obs.ref,run.sha,run.generation);
    if (replacement.fingerprint !== run.pending.fingerprint)
      return handoff('restore-ref-conflict');
  }

  const reply = obs.reply;
  const correlated = obs.delivery === 'received' && reply?.messageId === run.messageId &&
    reply.runId === run.runId && reply.sessionId === run.sessionId && reply.cycle === run.cycle &&
    reply.sha === run.sha && id(reply.id);
  const duplicate = correlated && (run.lastMessageProcessed === reply.id ||
    run.evidence.some(e=>e.messageId === run.messageId && e.id === reply.id));
  const decisionCursor = run.lastMessageProcessed;
  function consumeReply() {
    // An authenticated response also establishes delivery of this send.
    run.pending = null;
    run.lastMessageProcessed = reply.id;
    run.withdrawnSend = false;
    if (reply.kind === 'ack' && run.state === 'sent') {
      run.state = 'acknowledged';
      run.deadline = Math.min(run.globalDeadline,now + run.timeouts[run.phase]);
      return out('acknowledged');
    }
    const review = run.phase === 'review';
    const kindValid = review ? ['approved','changes'].includes(reply.kind) : reply.kind === 'corrected';
    const revisionValid = review ? reply.newSha === undefined && obs.ref?.sha === run.sha
      : obs.ref?.name === run.branch && obs.ref.sha === obs.sha &&
        (reply.newSha === obs.sha || (reply.newSha === undefined && obs.sha === run.sha));
    if (!kindValid || !id(reply.evidence) || !revisionValid || !ref(obs.ref) ||
        obs.clean !== true || obs.operation !== 'none' || !id(obs.provider) || !id(obs.model)) {
      record('reply-rejected',{id:reply.id,reason:!kindValid ? 'invalid-kind' :
        !id(reply.evidence) ? 'invalid-evidence' : 'invalid-observation'});
      return out('reply-rejected');
    }
    run.provider = obs.provider;
    run.model = obs.model;
    record(reply.kind,{id:reply.id,ref:reply.evidence,observedSha:obs.sha,provider:obs.provider,model:obs.model});
    if (review && obs.sha !== run.sha) return finish('stale');
    if (reply.kind === 'approved') return finish('approved');
    if (review && run.cycle === (run.lineage?.firstCycle ?? 1) + run.maxCycles - 1) return finish('exhausted');
    if (!review) {
      run.sha = obs.sha;
      run.cycle++;
    }
    address(run, review ? 'correction' : 'review');
    return out('next-phase');
  }
  if (!run.result && awaiting && correlated && !duplicate) {
    const consumed = consumeReply();
    if (consumed.diagnostic !== 'reply-rejected' || decision === undefined) return consumed;
  }

  if (decision !== undefined && !run.result) {
    const release = decision?.action === 'release' && decision.reason === 'no-final-response';
    const deny = decision?.action === 'deny' && decision.reason === 'permission-denied';
    const close = decision?.action === 'close' && ['global-timeout','owner-stop'].includes(decision.reason);
    const authority = release ? awaiting && now >= run.deadline :
      (close && decision.reason === 'global-timeout' ? expired : (deny || close) && allowed(run,decision.action,now));
    if (!authority || decision.generation !== run.generation || decision.attempt !== run.attempt ||
        decision.messageId !== run.messageId || decision.lastMessageProcessed !== decisionCursor ||
        !refs(decision.evidenceRefs)) return out('release-precondition');
    const drainedAfterRejection = correlated && obs.inboxDrained === true &&
      run.evidence.some(e=>e.kind === 'reply-rejected' && e.messageId === run.messageId && e.id === reply.id);
    const absent = (obs.delivery === 'absent' && reply == null) || drainedAfterRejection;
    if (release && (!free || !absent || run.pending)) return out('release-precondition');
    const result = deny ? 'denied' : 'aborted';
    record(result,{reason:decision.reason,evidenceRefs:[...decision.evidenceRefs],session:obs.session,
      delivery:drainedAfterRejection ? 'drained-after-rejection' : obs.delivery,
      observedSha:obs.sha,deadline:run.deadline,at:now,generation:run.generation,
      attempt:run.attempt,lastMessageProcessed:run.lastMessageProcessed});
    if (!free || run.pending || (awaiting && !absent)) return handoff('reconciliation-required');
    return finish(result);
  }
  const verdictChanged = run.result === 'approved' && obs.sha !== run.sha;
  if (verdictChanged) run.result = 'stale';
  if (!run.result && obs.sha !== run.sha) {
    if (awaiting) {
      if (expired) return out('global-timeout');
      return out(now >= run.deadline ? 'timeout' : 'revision-moved');
    }
    if (run.pending) return handoff('reconciliation-required');
    return finish('stale');
  }

  function issue(action,target = null,sha = run.sha) {
    const available = obs.session === 'missing' ? ['create','restore'].includes(action) : obs.session === 'idle' && action !== 'create';
    // Only a checkout issued with both grants and confirmed by receipt establishes this occupation.
    // Its checkpoint reserves exactly the inverse move until the restore receipt consumes it.
    if (action === 'restore') {
      if (run.phase !== 'review' || !same(obs.ref,run.checkedOutRef) || run.checkedOutRef.sha !== sha ||
          !same(target,run.occupationRef) || !run.authorizations.some(g=>covers(g,run,'restore',sha)))
        return handoff('restore-precondition');
    } else if (!allowed(run,action,now,sha) || (action === 'checkout' && !allowed(run,'restore',now,sha))) {
      return out('precondition');
    }
    if (!available || !safe) return out('precondition');
    if (['send','create'].includes(action) && (!id(obs.provider) || !id(obs.model))) return out('unobserved-model');
    if (action === 'send' && !id(obs.contentDigest)) return out('missing-content-digest');
    const retry = run.pending !== null;
    const generation = retry ? run.generation : run.generation + 1;
    const command = commandFor(run,obs,action,target,sha,generation);
    if (action === 'send' && run.withdrawnSend && run.attempt >= 2)
      return handoff('attempts-exhausted');
    if (retry) {
      if (command.fingerprint !== run.pending.fingerprint) return handoff('effect-descriptor-conflict');
      if (now < run.pending.retryAt) return out('await-reconciliation');
      if (run.attempt >= 2) return handoff('reconciliation-required');
    }
    if (action !== 'restore' && now + run.timeouts.ack > run.globalDeadline)
      return out('global-window-insufficient');
    run.generation = generation;
    run.attempt = retry || run.withdrawnSend ? run.attempt + 1 : 1;
    run.withdrawnSend = false;
    const retryAt = now + run.timeouts.ack;
    run.pending = {action,operationId:command.operationId,fingerprint:command.fingerprint,
      command:structuredClone(command),target,retryAt};
    if (action === 'send') {
      run.state = 'sent';
      run.provider = obs.provider;
      run.model = obs.model;
      run.deadline = retryAt;
    }
    return out('dispatch',command);
  }

  const preparing = ['ready','await-authorization'].includes(run.state);
  const needsCheckout = run.phase === 'review' && ref(obs.ref) && obs.ref.sha !== run.sha;
  const missingGrant = preparing && (!allowed(run,'send',now) ||
    (obs.session === 'missing' && !allowed(run,'create',now)) ||
    (needsCheckout && (!allowed(run,'checkout',now) || !allowed(run,'restore',now))));
  if (run.pending && !awaiting) {
    if (atWithdrawnTarget)
      return !expired && now < run.pending.retryAt ? out('await-reconciliation') : handoff('reconciliation-required');
    if (expired || (now >= run.pending.retryAt && run.attempt >= 2)) return handoff('reconciliation-required');
    if (!same(obs.ref,run.pending.command.expectedRef) || missingGrant || (!free && now >= run.pending.retryAt))
      return handoff('reconciliation-required');
    return issue(run.pending.action,run.pending.target,run.pending.command.sha);
  }
  if (missingGrant && run.phase === 'correction' && run.checkedOutRef) {
    address(run,'review');
    run.resumePhase = 'correction';
    run.state = 'restoring';
    return out('compensation-required');
  }
  if (run.result || run.state === 'restoring' || (missingGrant && run.phase === 'review')) {
    if (run.checkedOutRef) {
      if (!same(obs.ref,run.checkedOutRef)) return handoff('restore-ref-conflict');
      run.state = 'restoring';
      if (!run.result) run.resumePhase ??= 'review';
      if (expired && (!free || !safe))
        return handoff('restore-precondition');
      return issue('restore',run.occupationRef,run.checkedOutRef.sha);
    }
    run.occupationRef = null;
    if (run.result) {
      run.state = 'done';
      if (verdictChanged) return out('stale');
      return out(obs.reply ? 'late-after-close' : 'complete');
    }
    if (run.resumePhase) {
      address(run,run.resumePhase);
      run.resumePhase = null;
      run.state = 'await-authorization';
      return out('await-authorization');
    }
  }
  if (expired) return out('global-timeout');
  if (missingGrant) {
    run.state = 'await-authorization';
    return out('await-authorization');
  }
  if (preparing) {
    if (obs.session === 'missing') return issue('create');
    if (!safe || obs.session !== 'idle') return out('precondition');
    if (run.phase === 'review') {
      run.originalReviewerRef ??= {...obs.ref};
      run.occupationRef ??= {...obs.ref};
      if (!same(obs.ref,run.occupationRef) && !same(obs.ref,run.checkedOutRef)) return handoff('reviewer-ref-conflict');
      if (needsCheckout) return issue('checkout',{name:null,sha:run.sha});
    } else if (obs.ref.sha !== run.sha || obs.ref.name !== run.branch) {
      record('ref-conflict', {observedSha:obs.ref.sha});
      return finish('conflict');
    }
    return issue('send');
  }
  if (now < run.deadline) return out('waiting');
  if (run.state === 'sent' && (run.pending || run.withdrawnSend) && obs.delivery === 'absent' && reply == null)
    return issue('send');
  return out('timeout');
}
