import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recommend } from '../../packages/cli/cuvee/engine.mjs';
import { emptyLedger, recordDecision, reconcileOutcome, qualityFromLedger, exportRecords }
  from '../../packages/cli/cuvee/records.mjs';
import { validateLedger } from '../../packages/cli/cuvee/contract.mjs';
import { NOW, corpus } from './fixtures/scenarios.mjs';

const read = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const policy = read('../../packages/cli/cuvee/default-policy.json');
const catalog = read('./fixtures/catalog.json');
const decide = (id, patch = {}) => {
  const s = corpus().scenarios.find(x => x.id === id);
  return recommend({ request: { ...s.request, ...patch }, policy, catalog, snapshots: s.snapshots, now: NOW });
};
const outcome = (rec, result, used = rec.recommendation, at = NOW + 1) => ({
  version: 'cuvee.outcome.v1', decisionId: rec.decisionId,
  used: { provider: used.provider, agent: used.agent, model: used.model },
  result, evidenceRefs: [`fixture:${result}`], observedAt: at,
});

test('registrar es idempotente: la misma decisión no se duplica', () => {
  const rec = decide('S04-feature-balanced');
  const first = recordDecision(emptyLedger(), rec);
  assert.equal(first.result, 'appended');
  assert.equal(first.ledger.entries.length, 1);
  assert.equal(first.ledger.entries[0].status, 'open');
  const again = recordDecision(first.ledger, structuredClone(rec));
  assert.equal(again.result, 'duplicate');
  assert.deepEqual(again.ledger, first.ledger);
  validateLedger(again.ledger);
});

test('misma identidad con otro contenido es conflicto y no altera el registro', () => {
  const rec = decide('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const tampered = { ...structuredClone(rec), explanation: ['otro texto'] };
  const r = recordDecision(ledger, tampered);
  assert.equal(r.result, 'conflict');
  assert.deepEqual(r.ledger, ledger);
});

test('las funciones son puras: no mutan el registro recibido', () => {
  const ledger = emptyLedger();
  const snapshot = structuredClone(ledger);
  recordDecision(ledger, decide('S04-feature-balanced'));
  assert.deepEqual(ledger, snapshot);
});

test('una decisión nueva para la misma tarea reemplaza la abierta', () => {
  const a = decide('S04-feature-balanced');
  const b = decide('S04-feature-balanced', { risk: 'P1' });
  const { ledger } = recordDecision(emptyLedger(), a);
  const r = recordDecision(ledger, b);
  assert.equal(r.result, 'appended');
  assert.deepEqual(r.supersedes, [a.decisionId]);
  assert.equal(r.ledger.entries[0].status, 'superseded');
  assert.equal(r.ledger.entries[1].status, 'open');
});

test('una observación queda cerrada: no espera resultado', () => {
  const { ledger } = recordDecision(emptyLedger(), decide('S10-observe'));
  assert.equal(ledger.entries[0].status, 'closed');
});

test('resultado aceptado cierra la entrada y verifica si se siguió la recomendación', () => {
  const rec = decide('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const r = reconcileOutcome(ledger, outcome(rec, 'accepted'), { policy });
  assert.equal(r.result, 'recorded');
  assert.equal(r.reconciliation.followed, true);
  assert.deepEqual(r.reconciliation.deviations, []);
  assert.equal(r.reconciliation.nextAction, 'none');
  assert.equal(r.ledger.entries[0].status, 'closed');
  const dup = reconcileOutcome(r.ledger, outcome(rec, 'accepted'), { policy });
  assert.equal(dup.result, 'duplicate');
  assert.deepEqual(dup.ledger, r.ledger);
});

test('un desvío se informa campo por campo', () => {
  const rec = decide('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const r = reconcileOutcome(ledger, outcome(rec, 'accepted',
    { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-5-5' }), { policy });
  assert.equal(r.reconciliation.followed, false);
  assert.deepEqual(r.reconciliation.deviations, ['model']);
});

test('un fallo propone el fallback; al alcanzar maxFailures escala al Owner', () => {
  const rec = decide('S04-feature-balanced');
  let { ledger } = recordDecision(emptyLedger(), rec);
  const r1 = reconcileOutcome(ledger, outcome(rec, 'failed'), { policy });
  assert.equal(r1.reconciliation.nextAction, 'fallback');
  assert.equal(r1.reconciliation.fallback.candidateId, rec.fallback.candidateId);
  assert.equal(r1.reconciliation.failures, 1);
  ledger = r1.ledger;
  const retry = decide('S04-feature-balanced', { taskId: 't-s04' , risk: 'P1' });
  ledger = recordDecision(ledger, retry).ledger;
  const r2 = reconcileOutcome(ledger, outcome(retry, 'failed', retry.recommendation, NOW + 2), { policy });
  assert.equal(r2.reconciliation.failures, 2);
  assert.equal(r2.reconciliation.nextAction, 'escalate-owner');
  assert.equal(r2.reconciliation.suggestedElevationReason, 'two-equivalent-failures');
});

test('resultado unknown deja la entrada abierta y pide conciliar', () => {
  const rec = decide('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const r = reconcileOutcome(ledger, outcome(rec, 'unknown'), { policy });
  assert.equal(r.reconciliation.nextAction, 'reconcile');
  assert.equal(r.ledger.entries[0].status, 'open');
});

test('resultados para decisiones ausentes o reemplazadas no se registran', () => {
  const a = decide('S04-feature-balanced');
  const b = decide('S04-feature-balanced', { risk: 'P1' });
  let { ledger } = recordDecision(emptyLedger(), a);
  ledger = recordDecision(ledger, b).ledger;
  assert.equal(reconcileOutcome(ledger, outcome(a, 'accepted'), { policy }).result, 'not-open');
  const ghost = { ...outcome(a, 'accepted'), decisionId: 'f'.repeat(64) };
  assert.equal(reconcileOutcome(ledger, ghost, { policy }).result, 'unknown-decision');
});

test('dos resultados distintos en el mismo instante para la misma decisión son conflicto', () => {
  const rec = decide('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const r = reconcileOutcome(ledger, outcome(rec, 'unknown'), { policy });
  const c = reconcileOutcome(r.ledger, outcome(rec, 'accepted'), { policy });
  assert.equal(c.result, 'conflict');
});

test('la calidad se deriva solo de resultados que siguieron la recomendación', () => {
  const rec = decide('S04-feature-balanced');
  let { ledger } = recordDecision(emptyLedger(), rec);
  ledger = reconcileOutcome(ledger, outcome(rec, 'accepted'), { policy }).ledger;
  const other = decide('S01-housekeeping-economy');
  ledger = recordDecision(ledger, other).ledger;
  ledger = reconcileOutcome(ledger, outcome(other, 'rework',
    { provider: 'openai', agent: 'codex', model: 'gpt-6-luna' }), { policy }).ledger;
  assert.deepEqual(qualityFromLedger(ledger), { 'feature-development': { 'claude-sonnet': { accepted: 1, total: 1 } } });
});

test('export para Crianza/Mirador: sin texto libre, con estados y resumen', () => {
  const rec = decide('S04-feature-balanced');
  let { ledger } = recordDecision(emptyLedger(), rec);
  ledger = reconcileOutcome(ledger, outcome(rec, 'accepted'), { policy }).ledger;
  ledger = recordDecision(ledger, decide('S03-permissions-none-eligible')).ledger;
  const out = exportRecords(ledger, { generatedAt: NOW + 10 });
  assert.equal(out.version, 'cuvee.export.v1');
  assert.equal(out.source.capability, 'cuvee');
  assert.equal(out.records.length, 2);
  const [first] = out.records;
  assert.equal(first.recommended.model, 'claude-sonnet-5-5');
  assert.equal(first.outcomes[0].result, 'accepted');
  assert.equal(first.outcomes[0].followed, true);
  assert.ok(!('explanation' in first));
  assert.ok(!('factors' in (first.recommended ?? {})));
  assert.equal(out.summary.decisions, 2);
  assert.deepEqual(out.summary.byStatus, { recommended: 1, 'no-eligible-candidate': 1 });
  assert.equal(out.summary.outcomes.accepted, 1);
  assert.equal(out.summary.followed, 1);
  assert.ok(out.summary.telemetryStates.unavailable > 0);
  assert.deepEqual(exportRecords(ledger, { generatedAt: NOW + 10 }), out);
  assert.throws(() => exportRecords(ledger, {}), /generatedAt/);
});

test('un registro alterado se rechaza al validar', () => {
  const { ledger } = recordDecision(emptyLedger(), decide('S04-feature-balanced'));
  const bad = structuredClone(ledger);
  bad.entries[0].decision.status = 'observed';
  assert.throws(() => validateLedger(bad), /fingerprint/);
  assert.throws(() => recordDecision(bad, decide('S01-housekeeping-economy')), /fingerprint/);
});
