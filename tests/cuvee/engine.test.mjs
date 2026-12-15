import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recommend, AUTO_ENABLED, GATES } from '../../packages/cli/cuvee/engine.mjs';
import { NOW, claudeSnapshot, openaiUnavailable, corpus } from './fixtures/scenarios.mjs';

const read = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const policy = read('../../packages/cli/cuvee/default-policy.json');
const catalog = read('./fixtures/catalog.json');
const scenario = id => corpus().scenarios.find(s => s.id === id);
const run = (id, extra = {}) => {
  const s = scenario(id);
  return recommend({ request: s.request, policy, catalog, snapshots: s.snapshots, now: NOW, ...extra });
};

test('la política embebida reproduce exactamente la ponderación aprobada por el Owner', () => {
  // capacidad 30, presión/renovación 20, aptitud 20, calidad 15, continuidad 10, disponibilidad/latencia 5
  assert.deepEqual(policy.weights, { capacity: 30, pressure: 20, fit: 20, quality: 15, continuity: 10, availability: 5 });
  assert.equal(policy.allowPayPerToken, false);
  assert.equal(policy.maxIncrementalUsd, 0);
});

test('la taxonomía por defecto cubre exactamente las 16 categorías semánticas', () => {
  assert.deepEqual(Object.keys(policy.categories).sort(), [
    'agent-coordination', 'architecture', 'bug-fix', 'ci-cd', 'data-analysis', 'documentation', 'feature-development',
    'finops', 'housekeeping', 'independent-review', 'infrastructure-operations', 'refactoring', 'research',
    'security', 'testing', 'ux-ui',
  ]);
  for (const category of Object.keys(policy.categories)) {
    const request = { ...scenario('S04-feature-balanced').request, taskId: `t-${category}`, category };
    const r = recommend({ request, policy, catalog, snapshots: scenario('S04-feature-balanced').snapshots, now: NOW });
    assert.equal(r.requiredClass, policy.categories[category].class, category);
    assert.equal(r.status, 'recommended', category);
  }
});

test('auto está desactivado de forma fija', () => {
  assert.equal(AUTO_ENABLED, false);
  const r = run('S09-auto-hard-disabled');
  assert.deepEqual(r.mode, { requested: 'auto', effective: 'recommend', autoExecution: false,
    blockedBy: ['auto-hard-disabled-v1', 'certification-missing', 'owner-approval-missing'] });
  assert.equal(r.authorization.autoExecute, false);
});

test('las compuertas corren antes del puntaje: un descartado nunca recibe score', () => {
  const r = run('S02-security-sensitive-p0');
  assert.deepEqual(GATES, ['security', 'privacy', 'permissions', 'cost', 'capacity']);
  assert.equal(r.recommendation.candidateId, 'claude-opus');
  const rejected = Object.fromEntries(r.rejected.map(x => [x.candidateId, x.gate]));
  assert.equal(rejected['codex-astra'], 'privacy');
  assert.equal(rejected['claude-sonnet'], 'security');
  assert.ok(r.alternatives.every(a => !(a.candidateId in rejected)));
  assert.equal(r.recommendation.effort, 'high');
});

test('recomendación explicable: proveedor, agente, modelo, esfuerzo, factores y evidencia', () => {
  const r = run('S04-feature-balanced');
  assert.equal(r.version, 'cuvee.recommendation.v1');
  assert.equal(r.status, 'recommended');
  const { candidateId, provider, agent, model, effort, class: cls, score, factors } = r.recommendation;
  assert.deepEqual({ candidateId, provider, agent, model, effort, cls },
    { candidateId: 'claude-sonnet', provider: 'anthropic', agent: 'claude-code', model: 'claude-sonnet-5-5',
      effort: 'medium', cls: 'balanced' });
  // capacidad 0,6×30 + presión 1×20 + aptitud 1×20 + calidad 0,5×15 + continuidad 0×10 + disponibilidad 1×5
  assert.equal(score, 70.5);
  assert.deepEqual(Object.keys(factors), ['capacity', 'pressure', 'fit', 'quality', 'continuity', 'availability']);
  assert.deepEqual(Object.fromEntries(Object.entries(factors).map(([k, v]) => [k, v.contribution])),
    { capacity: 18, pressure: 20, fit: 20, quality: 7.5, continuity: 0, availability: 5 });
  assert.ok(r.alternatives.length >= 1);
  assert.deepEqual(r.incrementalCost, { usd: 0, state: 'known', basis: 'subscription-included' });
  assert.equal(r.impact.consumes, 'included-capacity');
  assert.equal(r.fallback.action, 'use-alternative');
  assert.equal(r.authorization.required, true);
  assert.deepEqual(r.authorization.reasons, ['handoff-requires-existing-delegation']);
  assert.match(r.evidence.policyDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(r.evidence.missingTelemetry, ['anthropic/api']);
  assert.ok(r.explanation.length >= 3);
});

test('identidad idempotente: mismas entradas y mismo now dan el mismo decisionId; el orden no importa', () => {
  const s = scenario('S04-feature-balanced');
  const a = recommend({ request: s.request, policy, catalog, snapshots: s.snapshots, now: NOW });
  const b = recommend({ request: s.request, policy, catalog, snapshots: [...s.snapshots].reverse(), now: NOW });
  assert.deepEqual(a, b);
  const c = recommend({ request: { ...s.request, taskId: 'otra' }, policy, catalog, snapshots: s.snapshots, now: NOW });
  assert.notEqual(a.decisionId, c.decisionId);
  // La presión depende del tiempo restante: otra hora de evaluación es otra decisión, nunca un conflicto.
  const later = recommend({ request: s.request, policy, catalog, snapshots: s.snapshots, now: NOW + 1000 });
  assert.notEqual(later.decisionId, a.decisionId);
  assert.equal(later.evidence.evaluatedAt, NOW + 1000);
});

test('costo desconocido nunca es cero: pay-per-token y créditos sin importe se descartan', () => {
  const r = run('S01-housekeeping-economy');
  assert.deepEqual(r.rejected.find(x => x.candidateId === 'api-metered'),
    { candidateId: 'api-metered', gate: 'cost', reason: 'pay-per-token-not-authorized' });
  const allowed = { ...policy, allowPayPerToken: true };
  const r2 = run('S01-housekeeping-economy', { policy: allowed });
  assert.equal(r2.rejected.find(x => x.candidateId === 'api-metered').reason, 'incremental-cost-unknown');
  const priced = structuredClone(catalog);
  priced.candidates.find(c => c.id === 'api-metered').incrementalUsd = 0.4;
  const r3 = run('S01-housekeeping-economy', { policy: allowed, catalog: priced });
  assert.equal(r3.rejected.find(x => x.candidateId === 'api-metered').reason, 'over-budget');
});

test('un presupuesto del pedido solo puede bajar el de la política', () => {
  const allowed = { ...policy, allowPayPerToken: true, maxIncrementalUsd: 1 };
  const priced = structuredClone(catalog);
  priced.candidates.find(c => c.id === 'api-metered').incrementalUsd = 0.4;
  const s = scenario('S01-housekeeping-economy');
  const ok = recommend({ request: s.request, policy: allowed, catalog: priced, snapshots: s.snapshots, now: NOW });
  assert.ok(!ok.rejected.some(x => x.candidateId === 'api-metered'));
  const low = recommend({ request: { ...s.request, budget: { maxIncrementalUsd: 0.1 } }, policy: allowed,
    catalog: priced, snapshots: s.snapshots, now: NOW });
  assert.equal(low.rejected.find(x => x.candidateId === 'api-metered').reason, 'over-budget');
  const high = recommend({ request: { ...s.request, budget: { maxIncrementalUsd: 50 } }, policy,
    catalog: priced, snapshots: s.snapshots, now: NOW });
  assert.equal(high.rejected.find(x => x.candidateId === 'api-metered').reason, 'pay-per-token-not-authorized');
});

test('capacidad incluida agotada: sin adicional descarta por capacidad; con adicional, por costo', () => {
  const r = run('S05-included-exhausted');
  assert.equal(r.rejected.find(x => x.candidateId === 'claude-sonnet').reason, 'included-capacity-exhausted');
  assert.equal(r.recommendation.candidateId, 'codex-astra');
  assert.equal(r.incrementalCost.state, 'conditional');
  assert.ok(r.authorization.reasons.includes('verify-zero-incremental-cost-at-effect'));
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.confidence.gaps.includes('telemetry-unavailable'));
  const r2 = run('S06-additional-would-be-consumed');
  assert.equal(r2.rejected.find(x => x.candidateId === 'claude-sonnet').reason, 'would-consume-additional-capacity');
  const unknownAdditional = claudeSnapshot({ fiveHour: 100 });
  unknownAdditional.metrics.capacity.additional = { state: 'unknown', reason: 'absent-in-source' };
  const r3 = recommend({ request: scenario('S05-included-exhausted').request, policy, catalog,
    snapshots: [unknownAdditional, openaiUnavailable()], now: NOW });
  assert.equal(r3.rejected.find(x => x.candidateId === 'claude-sonnet').reason, 'included-exhausted-additional-unknown');
});

test('lo desconocido no supera a lo conocido por ser desconocido', () => {
  const r = run('S14-signal-raises');
  assert.equal(r.recommendation.candidateId, 'claude-opus');
  const astra = r.alternatives.find(a => a.candidateId === 'codex-astra');
  assert.ok(astra.score < r.recommendation.score);
});

test('observe no produce recomendación accionable ni pide autorización', () => {
  const r = run('S10-observe');
  assert.equal(r.status, 'observed');
  assert.equal(r.recommendation, null);
  assert.equal(r.shadow.candidateId, 'claude-haiku');
  assert.deepEqual(r.authorization, { autoExecute: false, required: false, authority: null, reasons: [] });
});

test('sin candidato elegible decide el Owner', () => {
  const r = run('S03-permissions-none-eligible');
  assert.equal(r.status, 'no-eligible-candidate');
  assert.equal(r.recommendation, null);
  assert.deepEqual(r.fallback, { action: 'escalate-owner', reason: 'no-eligible-candidate' });
  assert.equal(r.authorization.authority, 'owner');
  assert.equal(r.rejected.find(x => x.candidateId === 'claude-sonnet').reason, 'missing:network');
});

test('la calidad observada (Crianza) entra como evidencia y cambia el puntaje', () => {
  const base = run('S04-feature-balanced');
  const withHistory = run('S04-feature-balanced',
    { quality: { 'feature-development': { 'claude-sonnet': { accepted: 9, total: 10 } } } });
  assert.ok(withHistory.recommendation.score > base.recommendation.score);
  assert.equal(withHistory.recommendation.factors.quality.basis, 'accepted=9/10');
  assert.notEqual(withHistory.decisionId, base.decisionId);
  assert.throws(() => run('S04-feature-balanced', { quality: { x: { y: { accepted: 3, total: 1 } } } }), /accepted/);
});

test('entradas inválidas fallan cerrado', () => {
  const s = scenario('S04-feature-balanced');
  const bad = [
    { ...s.request, category: 'unknown-category' },
    { ...s.request, signals: ['made-up'] },
    { ...s.request, elevation: { toClass: 'frontier', reason: 'because' } },
    { ...s.request, mode: 'execute' },
    { ...s.request, extra: true },
  ];
  for (const request of bad)
    assert.throws(() => recommend({ request, policy, catalog, snapshots: s.snapshots, now: NOW }), TypeError);
  assert.throws(() => recommend({ request: s.request, policy: { ...policy, weights: { ...policy.weights, fit: 21 } },
    catalog, snapshots: [], now: NOW }), /sumar 100/);
  // La asignación anterior usaba claves que ya no existen: se rechaza en vez de reinterpretarse.
  const legacy = { fit: 30, cost: 20, capacity: 20, quality: 15, latency: 10, continuity: 5 };
  assert.throws(() => recommend({ request: s.request, policy: { ...policy, weights: legacy },
    catalog, snapshots: [], now: NOW }), /weights/);
});

test('un candidato no seleccionable se descarta en la compuerta de seguridad', () => {
  const c = structuredClone(catalog);
  c.candidates.find(k => k.id === 'claude-haiku').selectable = false;
  const r = run('S01-housekeeping-economy', { catalog: c });
  assert.deepEqual(r.rejected.find(x => x.candidateId === 'claude-haiku'),
    { candidateId: 'claude-haiku', gate: 'security', reason: 'not-selectable' });
});
