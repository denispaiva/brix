import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const version = 'agent-coordination.v1';
export const defaults = { ack: 120_000, review: 900_000, correction: 1_800_000 };
export const day = 86_400_000;
export const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
export const shaId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
export const ref = value => exact(value, ['name','sha']) && (value.name === null || id(value.name)) && shaId(value.sha);
export const same = (a,b) => Boolean(a && b && a.name === b.name && a.sha === b.sha);
export const refs = value => Array.isArray(value) && value.length > 0 && Array.from(value).every(id);
export const clock = value => integer(value, 0, Number.MAX_SAFE_INTEGER - 7 * day);
export const actions = ['create','checkout','restore','send'];

export function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])]));
  return value;
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function config(run) {
  return [version,run.runId,run.repository,run.task,run.branch,run.initialSha,run.pr,run.reviewer,run.corrector,
    run.timeouts,run.globalTimeoutMs,run.lineage,run.maxCycles];
}

export function participant(value) {
  return exact(value,['workspaceId','sessionId','role']) && Object.values(value).every(id);
}

// Qualifiers must survive storage: JSON dropping an unknown field could widen a grant.
export function validGrants(grants) {
  return Array.isArray(grants) && grants.every(grant =>
    grant && [grant.runId, grant.repository, grant.task, grant.authority].every(id) &&
    shaId(grant.sha) && Array.isArray(grant.actions) && grant.actions.every(id) &&
    (!Object.hasOwn(grant, 'expiresAt') || clock(grant.expiresAt)) &&
    Reflect.ownKeys(grant).length === Object.keys(grant).length &&
    isDeepStrictEqual(grant, JSON.parse(JSON.stringify(grant))));
}

export function validLineage(value, runId, maxCycles) {
  return value === null || (exact(value,['parentRunId','parentEvidenceRefs','firstCycle']) &&
    id(value.parentRunId) && value.parentRunId !== runId && refs(value.parentEvidenceRefs) &&
    integer(value.firstCycle,2,Number.MAX_SAFE_INTEGER - maxCycles));
}

const commandKeys = ['version','generation','action','runId','repository','task','pr','sha','branch','phase',
  'role','workspaceId','sessionId','messageId','cycle','target','observedSha','expectedRef','extraCostLimit',
  'provider','model','contentDigest'];

export function commandFor(run, obs, action, target, sha, generation) {
  const usesAgent = action === 'create' || action === 'send';
  const descriptor = { version, generation, action, runId:run.runId, repository:run.repository, task:run.task,
    pr:run.pr, sha, branch:run.branch, phase:run.phase, role:run.role, workspaceId:run.workspaceId,
    sessionId:run.sessionId, messageId:run.messageId, cycle:run.cycle, target, observedSha:obs.sha,
    expectedRef:{name:obs.ref.name,sha:obs.ref.sha}, extraCostLimit:0,
    provider:usesAgent ? obs.provider : null, model:usesAgent ? obs.model : null,
    contentDigest:action === 'send' ? obs.contentDigest : null };
  return {...descriptor, operationId:JSON.stringify([version,run.runId,generation]), fingerprint:digest(descriptor)};
}

function validPending(p, run) {
  if (p === null) return true;
  if (!exact(p,['operationId','action','fingerprint','command','target','retryAt']) ||
      !exact(p.command,[...commandKeys,'operationId','fingerprint'])) return false;
  const {operationId,fingerprint,...descriptor} = p.command;
  return actions.includes(p.action) && p.action === descriptor.action && p.fingerprint === fingerprint &&
    digest(descriptor) === fingerprint && operationId === p.operationId && descriptor.generation === run.generation &&
    operationId === JSON.stringify([version,run.runId,run.generation]) && descriptor.runId === run.runId &&
    descriptor.sessionId === run.sessionId && descriptor.workspaceId === run.workspaceId &&
    descriptor.version === version && descriptor.phase === run.phase && descriptor.role === run.role &&
    descriptor.cycle === run.cycle && descriptor.branch === run.branch && descriptor.task === run.task &&
    descriptor.pr === run.pr && descriptor.extraCostLimit === 0 && shaId(descriptor.observedSha) &&
    descriptor.messageId === run.messageId && descriptor.repository === run.repository &&
    (p.target === null ? descriptor.target === null : ref(p.target) && same(p.target,descriptor.target)) &&
    ref(descriptor.expectedRef) && shaId(descriptor.sha) && integer(p.retryAt,0,Number.MAX_SAFE_INTEGER);
}

const checkpointKeys = ('version schema configDigest runId repository task branch sha initialSha pr maxCycles timeouts ' +
  'globalTimeoutMs globalDeadline lastObservedAt lineage reviewer corrector authorizations phase cycle result lastMessageProcessed ' +
  'evidence originalReviewerRef occupationRef checkedOutRef withdrawnTarget provider model generation attempt ' +
  'role workspaceId sessionId messageId pending deadline state resumePhase withdrawnSend').split(' ');
const states = ['ready','await-authorization','sent','acknowledged','restoring','done','handoff'];
const results = [null,'approved','exhausted','aborted','denied','stale','conflict'];

const evidenceFields = {
  approved: ['id','ref','observedSha','provider','model'],
  changes: ['id','ref','observedSha','provider','model'],
  corrected: ['id','ref','observedSha','provider','model'],
  'reply-rejected': ['id','reason'],
  'ref-conflict': ['observedSha'],
  'effect-refused': ['operationId'],
  'effect-failed': ['operationId'],
  handoff: ['reason','operationId','priorResult'],
  aborted: ['reason','evidenceRefs','session','delivery','observedSha','deadline','at','generation','attempt','lastMessageProcessed'],
  denied: ['reason','evidenceRefs','session','delivery','observedSha','deadline','at','generation','attempt','lastMessageProcessed'],
};

function validEvidence(e,run) {
  if (!e || !Object.hasOwn(evidenceFields,e.kind) ||
      !exact(e,['kind','cycle','messageId','sha','phase','workspaceId','sessionId',...evidenceFields[e.kind]]) ||
      !integer(e.cycle,run.lineage?.firstCycle ?? 1,run.cycle) || !shaId(e.sha) ||
      !['review','correction'].includes(e.phase)) return false;
  const actor = e.phase === 'review' ? run.reviewer : run.corrector;
  if (Object.hasOwn(e, 'observedSha') && !shaId(e.observedSha)) return false;
  if (['aborted','denied'].includes(e.kind) &&
      (!['received','absent','unknown','drained-after-rejection'].includes(e.delivery) ||
       !['idle','missing','running','active','unknown'].includes(e.session) || !clock(e.at) ||
       !integer(e.generation,0,run.generation) || !integer(e.attempt,0,2) ||
       !['global-timeout','owner-stop','permission-denied','no-final-response'].includes(e.reason) ||
       !(e.deadline === null || integer(e.deadline,0,Number.MAX_SAFE_INTEGER)) ||
       !(e.lastMessageProcessed === null || id(e.lastMessageProcessed)))) return false;
  if (Object.hasOwn(e, 'provider') && (!id(e.provider) || !id(e.model))) return false;
  if (e.kind === 'handoff' && !results.includes(e.priorResult)) return false;
  return e.workspaceId === actor.workspaceId && e.sessionId === actor.sessionId &&
    e.messageId === JSON.stringify([run.runId,e.sha,e.cycle,e.phase,e.sessionId]) &&
    (!Object.hasOwn(e,'evidenceRefs') || refs(e.evidenceRefs)) &&
    (!Object.hasOwn(e,'id') || id(e.id)) && (!Object.hasOwn(e,'ref') || id(e.ref)) &&
    (!Object.hasOwn(e,'reason') || id(e.reason));
}

function validState(r) {
  const waiting = ['sent','acknowledged'].includes(r.state);
  if (r.checkedOutRef && !r.occupationRef) return false;
  if (r.globalDeadline === null && (r.generation || r.state !== 'ready')) return false;
  if (waiting && (r.deadline === null || r.attempt < 1 || r.deadline > r.globalDeadline)) return false;
  if (r.pending && (!r.generation || !r.attempt)) return false;
  if (r.pending?.action === 'send' && !['sent','handoff'].includes(r.state)) return false;
  if (typeof r.withdrawnSend !== 'boolean' || (r.withdrawnSend && (r.pending || !['sent','handoff'].includes(r.state)))) return false;
  if (r.state === 'done') return r.result !== null && r.checkedOutRef === null && r.pending === null;
  if (r.state === 'handoff') return r.result === 'conflict' && r.evidence.at(-1)?.kind === 'handoff';
  if (r.state === 'restoring') return r.phase === 'review' && (r.result !== null || r.resumePhase !== null);
  return r.result === null && r.resumePhase === null;
}

export function validateCheckpoint(r) {
  const first = r?.lineage?.firstCycle ?? 1;
  const actor = r?.phase === 'review' ? r.reviewer : r?.corrector;
  if (!exact(r,checkpointKeys) || r.version !== version || r.schema !== 1 || !shaId(r.sha) || !shaId(r.initialSha) ||
      ![r.runId,r.repository,r.task,r.branch].every(id) || !(r.pr === null || id(r.pr)) ||
      !integer(r.maxCycles,1,3) || !validLineage(r.lineage,r.runId,r.maxCycles) ||
      !integer(r.cycle,first,first+r.maxCycles-1) || !participant(r.reviewer) || !participant(r.corrector) ||
      r.reviewer.workspaceId === r.corrector.workspaceId || r.reviewer.sessionId === r.corrector.sessionId ||
      !['review','correction'].includes(r.phase) || actor.role !== r.role ||
      actor.workspaceId !== r.workspaceId || actor.sessionId !== r.sessionId ||
      r.messageId !== JSON.stringify([r.runId,r.sha,r.cycle,r.phase,r.sessionId]) ||
      !exact(r.timeouts,Object.keys(defaults)) || !Object.values(r.timeouts).every(n=>integer(n,1,day)) ||
      !integer(r.globalTimeoutMs,1,7*day) || r.configDigest !== digest(config(r)) ||
      ![r.globalDeadline,r.deadline].every(n=>n === null || integer(n,0,Number.MAX_SAFE_INTEGER)) ||
      (r.lastObservedAt !== null && !clock(r.lastObservedAt)) || ((r.lastObservedAt === null) !== (r.globalDeadline === null)) ||
      ![r.provider,r.model,r.lastMessageProcessed].every(n=>n === null || id(n)) ||
      ![r.originalReviewerRef,r.occupationRef,r.checkedOutRef,r.withdrawnTarget].every(v=>v === null || ref(v)) ||
      !states.includes(r.state) || !results.includes(r.result) || !validGrants(r.authorizations) ||
      ![null,'review','correction'].includes(r.resumePhase) || !Array.isArray(r.evidence) ||
      !r.evidence.every(e=>validEvidence(e,r)) || !validState(r) ||
      !integer(r.generation,0,Number.MAX_SAFE_INTEGER) || !integer(r.attempt,0,2) || !validPending(r.pending,r))
    throw new TypeError('invalid agent-coordination.v1 checkpoint');
}

export function validReceipt(effect, pending) {
  if (!effect || !pending) return false;
  const keys = ['operationId','fingerprint','status'];
  if (effect.reason === 'withdrawn-before-dispatch' && effect.status === 'refused') keys.push('reason');
  return exact(effect,keys) && effect.operationId === pending.operationId &&
    effect.fingerprint === pending.fingerprint && ['applied','refused','failed','unknown'].includes(effect.status);
}
