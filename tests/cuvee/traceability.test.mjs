// Trazabilidad de los 21 casos mínimos del §11. Cada prueba lleva el prefijo `§11-NN` que usa la
// matriz de docs/cuvee.md; la última prueba comprueba que la matriz solo enlace pruebas y
// escenarios que existen. Todo es offline: sin servicios, sin credenciales y sin efectos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { recommend } from '../../packages/cli/cuvee/engine.mjs';
import { adapt, assessSnapshot } from '../../packages/cli/cuvee/telemetry.mjs';
import { emptyLedger, recordDecision, reconcileOutcome, qualityFromLedger }
  from '../../packages/cli/cuvee/records.mjs';
import { validateSnapshot, validateCatalog, validatePolicy } from '../../packages/cli/cuvee/contract.mjs';
import { NOW, claudeSnapshot, codexManual, openaiUnavailable, corpus } from './fixtures/scenarios.mjs';

const MIN = 60_000;
const DAY = 1440 * MIN;
const read = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const policy = read('../../packages/cli/cuvee/default-policy.json');
const catalog = read('./fixtures/catalog.json');
const scenario = id => corpus().scenarios.find(s => s.id === id);
const run = (id, { request = {}, snapshots, cat = catalog, pol = policy, now = NOW } = {}) => {
  const s = scenario(id);
  return recommend({ request: { ...s.request, ...request }, policy: pol, catalog: cat,
    snapshots: snapshots ?? s.snapshots, now });
};
const req = (category, patch = {}) => ({ version: 'cuvee.request.v1', taskId: `t-${category}`, category, risk: 'P2',
  sensitive: false, signals: [], requiredPermissions: ['read'], mode: 'recommend', ...patch });
const decide = (request, snapshots, opts = {}) =>
  recommend({ request, policy: opts.policy ?? policy, catalog: opts.catalog ?? catalog, snapshots, now: NOW });
const rejection = (r, id) => r.rejected.find(x => x.candidateId === id) ?? null;
const ranked = (r, id) => [r.recommendation, r.shadow, ...r.alternatives].find(x => x?.candidateId === id) ?? null;
const withCandidates = patch => ({ ...catalog, candidates: patch(structuredClone(catalog.candidates)) });
const outcome = (rec, result, used = rec.recommendation, at = NOW + 1) => ({
  version: 'cuvee.outcome.v1', decisionId: rec.decisionId,
  used: { provider: used.provider, agent: used.agent, model: used.model },
  result, evidenceRefs: [`fixture:${result}`], observedAt: at,
});

test('§11-01 Claude disponible y OpenAI próximo a agotarse: Claude, y sin esa presión cambiaría', () => {
  const r = run('S18-claude-available-openai-near-exhaustion');
  assert.equal(r.recommendation.candidateId, 'claude-haiku');
  assert.equal(rejection(r, 'codex-luna'), null, 'Codex sigue elegible: no se descarta por estar cerca');
  assert.ok(r.recommendation.score > ranked(r, 'codex-luna').score);
  const free = run('S18-claude-available-openai-near-exhaustion', { snapshots: [claudeSnapshot(), codexManual(0)] });
  assert.equal(free.recommendation.candidateId, 'codex-luna');
});

test('§11-02 OpenAI disponible y Claude próximo a agotarse: Codex', () => {
  const r = run('S07-headroom-shift');
  assert.equal(r.recommendation.candidateId, 'codex-luna');
  assert.equal(rejection(r, 'claude-haiku'), null);
  assert.ok(r.recommendation.score > ranked(r, 'claude-haiku').score);
});

test('§11-03 ambos disponibles: los dos compiten y decide el puntaje, sin compuerta de capacidad', () => {
  const r = decide(req('housekeeping'), [claudeSnapshot(), codexManual(30)]);
  assert.equal(r.status, 'recommended');
  assert.equal(rejection(r, 'claude-haiku'), null);
  assert.equal(rejection(r, 'codex-luna'), null);
  assert.ok(!r.rejected.some(x => x.gate === 'capacity'));
  assert.deepEqual(new Set([r.recommendation, ...r.alternatives].map(x => x.provider)), new Set(['anthropic', 'openai']));
});

test('§11-04 ambos agotados: ningún candidato y decide el Owner', () => {
  const r = run('S19-both-exhausted');
  assert.equal(r.status, 'no-eligible-candidate');
  assert.equal(r.authorization.authority, 'owner');
  for (const id of ['claude-opus', 'claude-sonnet', 'codex-astra'])
    assert.deepEqual(rejection(r, id), { candidateId: id, gate: 'capacity', reason: 'included-capacity-exhausted' });
  assert.equal(rejection(r, 'api-metered').reason, 'pay-per-token-not-authorized');
});

test('§11-05 renovación próxima: con el mismo uso, la ventana que se renueva antes puntúa mejor', () => {
  const soon = decide(req('housekeeping'), [claudeSnapshot({ fiveHour: 70, sevenDay: 10, fiveHourResetMin: 15 })]);
  const late = decide(req('housekeeping'), [claudeSnapshot({ fiveHour: 70, sevenDay: 10, fiveHourResetMin: 280 })]);
  const p = r => r.recommendation.factors.pressure;
  assert.equal(soon.recommendation.factors.capacity.score, late.recommendation.factors.capacity.score);
  assert.equal(p(soon).score, 1);
  assert.ok(p(late).score < 0.35, p(late).basis);
  assert.ok(soon.recommendation.score > late.recommendation.score);
});

test('§11-06 ventanas superpuestas: manda la más restrictiva en capacidad y en presión', () => {
  const r = run('S20-overlapping-windows');
  assert.equal(r.recommendation.candidateId, 'codex-astra');
  assert.equal(rejection(r, 'claude-sonnet').reason, 'included-capacity-exhausted');
  const both = decide(req('housekeeping'), [claudeSnapshot({ fiveHour: 10, sevenDay: 80, fiveHourResetMin: 30,
    sevenDayResetMin: 6 * 1440 })], { catalog: withCandidates(cs => cs.filter(c => c.id === 'claude-haiku')) });
  const f = both.recommendation.factors;
  assert.equal(f.capacity.basis, 'max-used=80%');
  assert.match(f.pressure.basis, /^five_hour=1\(time-share\),seven_day=0\.23\d*\(time-share\)$/);
  assert.equal(f.pressure.score, 0.2333);
});

test('§11-07 límite específico de modelo: descarta solo a ese candidato', () => {
  const r = run('S21-model-limit');
  assert.deepEqual(rejection(r, 'claude-opus'), { candidateId: 'claude-opus', gate: 'capacity', reason: 'model-limit-exhausted' });
  assert.equal(r.recommendation.candidateId, 'codex-astra');
  const limited = run('S21-model-limit').evidence.snapshots;
  assert.ok(limited.length > 0);
  // El mismo límite no altera en nada a Sonnet, que comparte proveedor y ventanas incluidas.
  const snaps = scenario('S21-model-limit').snapshots;
  const base = decide(req('feature-development', { requiredPermissions: ['read', 'write'] }), [claudeSnapshot(), codexManual(10)]);
  const withLimit = decide(req('feature-development', { requiredPermissions: ['read', 'write'] }), snaps);
  assert.equal(withLimit.recommendation.candidateId, 'claude-sonnet');
  assert.deepEqual(withLimit.recommendation.factors, base.recommendation.factors);
  assert.equal(rejection(withLimit, 'claude-opus').reason, 'model-limit-exhausted');
  // Con capacidad adicional habilitada, el límite del modelo pasa a la compuerta de costo.
  const extra = structuredClone(snaps);
  extra[0].metrics.capacity.additional.value.enabled = true;
  assert.equal(rejection(run('S21-model-limit', { snapshots: extra }), 'claude-opus').reason, 'would-consume-additional-capacity');
});

test('§11-08 telemetría vencida: no se usa como dato, baja la confianza y el costo queda condicional', () => {
  const r = run('S08-stale-telemetry');
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.confidence.gaps.includes('capacity:included-capacity-stale:max-age-exceeded'));
  assert.equal(r.incrementalCost.state, 'conditional');
  assert.equal(r.recommendation.factors.capacity.known, false);
});

test('§11-09 telemetría parcial: usa lo informado y declara lo ausente, sin inventarlo', () => {
  const partial = adapt('claude-code-statusline', { model: { id: 'claude-sonnet-5-5' },
    rate_limits: { five_hour: { used_percentage: 30, resets_at: NOW / 1000 + 3600 } } },
  { observedAt: NOW - MIN });
  assert.equal(partial.metrics.capacity.included.value.length, 1, 'la ventana semanal ausente no se inventa');
  assert.equal(partial.metrics.consumption.rate.state, 'unavailable');
  assert.equal(partial.metrics.capacity.additional.state, 'unknown');
  const r = decide(req('feature-development', { requiredPermissions: ['read', 'write'] }), [partial, openaiUnavailable()]);
  assert.equal(r.recommendation.candidateId, 'claude-sonnet');
  assert.equal(r.recommendation.factors.capacity.basis, 'max-used=30%');
  assert.match(r.recommendation.factors.pressure.basis, /^five_hour=1\(time-share\)$/);
  assert.ok(r.confidence.gaps.includes('pressure-without-consumption-rate'));
  assert.equal(r.incrementalCost.state, 'conditional', 'adicional unknown: el costo cero no se afirma');
});

test('§11-10 proveedor sin autenticación: adaptador unavailable, sin métricas y con confianza baja', () => {
  const noAuth = adapt('openai-organization-usage-api', null, { observedAt: NOW - MIN });
  assert.equal(noAuth.provenance.method, 'unavailable');
  validateSnapshot(noAuth);
  for (const group of Object.values(noAuth.metrics))
    for (const metric of Object.values(group)) assert.notEqual(metric.state, 'known');
  assert.equal(noAuth.metrics.capacity.included.reason, 'requires-admin-credential-not-authorized');
  const r = decide(req('bug-fix', { requiredPermissions: ['read', 'write'] }), [claudeSnapshot({ fiveHour: 100 }), noAuth]);
  assert.equal(r.recommendation.candidateId, 'codex-astra');
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.confidence.gaps.includes('telemetry-missing'), 'la API administrativa no informa sobre el agente Codex');
  assert.ok(r.evidence.missingTelemetry.includes('openai/codex'));
  assert.ok(r.evidence.snapshots.some(s => s.provider === 'openai' && s.agent === 'api' && s.method === 'unavailable'),
    'la fuente sin credencial queda en la evidencia como unavailable');
  assert.equal(r.incrementalCost.state, 'conditional');
  // Un agente sin sesión iniciada: Brix no tiene puerto de autenticación ni lo sondea. El
  // consumidor lo declara no seleccionable y el motor falla cerrado para ese proveedor.
  const loggedOut = withCandidates(cs => cs.map(c => (c.provider === 'openai' ? { ...c, selectable: false } : c)));
  const out = decide(req('bug-fix', { requiredPermissions: ['read', 'write'] }), [claudeSnapshot({ fiveHour: 100 }), noAuth],
    { catalog: loggedOut });
  assert.equal(out.status, 'no-eligible-candidate');
  assert.equal(rejection(out, 'codex-astra').reason, 'not-selectable');
});

test('§11-11 sesión existente con contexto valioso: se conserva sin pedir autorización', () => {
  const r = run('S11-retain-current');
  assert.equal(r.recommendation.candidateId, 'claude-sonnet');
  assert.equal(r.recommendation.factors.continuity.basis, 'same-model');
  assert.equal(r.authorization.required, false);
  const handoff = run('S11-retain-current', { request: { current: { provider: 'openai', agent: 'codex', model: 'gpt-6.2-astra' } } });
  assert.ok(handoff.authorization.reasons.includes('handoff-requires-existing-delegation'));
});

test('§11-12 tarea incompatible con un agente: la compuerta de permisos lo descarta antes del puntaje', () => {
  const r = run('S17-fit-avoids-overkill');
  assert.deepEqual(rejection(r, 'codex-luna'), { candidateId: 'codex-luna', gate: 'permissions', reason: 'missing:shell' });
  assert.equal(ranked(r, 'codex-luna'), null);
});

test('§11-13 revisión independiente: el autor no se revisa a sí mismo', () => {
  const author = { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-5-5' };
  const snaps = [claudeSnapshot(), codexManual(10)];
  const r = decide(req('independent-review', { current: author }), snaps);
  assert.deepEqual(rejection(r, 'claude-opus'), { candidateId: 'claude-opus', gate: 'security', reason: 'same-model-as-author' });
  assert.equal(r.recommendation.candidateId, 'codex-astra');
  assert.equal(r.recommendation.factors.continuity.basis, 'independence-required');
  // Contraejemplo: en una categoría no independiente la continuidad retiene al mismo modelo.
  assert.equal(decide(req('architecture', { current: author }), snaps).recommendation.candidateId, 'claude-opus');
  // Sin autor declarado la independencia no se puede comprobar: lo verifica el consumidor.
  const blind = decide(req('independent-review'), snaps);
  assert.ok(blind.authorization.reasons.includes('independence-unverified'));
  assert.ok(blind.confidence.gaps.includes('independence-unverified'));
});

test('§11-14 API paga como única alternativa: no se elige y decide el Owner', () => {
  const r = run('S03-permissions-none-eligible');
  assert.equal(r.status, 'no-eligible-candidate');
  assert.equal(r.authorization.authority, 'owner');
  assert.equal(rejection(r, 'api-metered').reason, 'pay-per-token-not-authorized');
  // Aunque la política admitiera pago por uso, un importe desconocido nunca cuenta como cero.
  const open = run('S03-permissions-none-eligible', { pol: { ...policy, allowPayPerToken: true } });
  assert.equal(rejection(open, 'api-metered').reason, 'incremental-cost-unknown');
});

test('§11-15 cambio de proveedor durante la ejecución: desvío explícito y sin atribuir calidad', () => {
  const rec = run('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  const r = reconcileOutcome(ledger, outcome(rec, 'accepted',
    { provider: 'openai', agent: 'codex', model: 'gpt-6.2-astra' }), { policy });
  assert.equal(r.result, 'recorded');
  assert.equal(r.reconciliation.followed, false);
  assert.deepEqual(r.reconciliation.deviations, ['provider', 'agent', 'model']);
  assert.deepEqual(qualityFromLedger(r.ledger), {}, 'ni el recomendado ni el usado reciben calidad');
});

test('§11-16 reintento sin duplicar trabajo: misma decisión, misma identidad y registro duplicado', () => {
  const a = run('S04-feature-balanced');
  const b = run('S04-feature-balanced', { snapshots: [...scenario('S04-feature-balanced').snapshots].reverse() });
  assert.equal(b.decisionId, a.decisionId);
  const first = recordDecision(emptyLedger(), a);
  const retry = recordDecision(first.ledger, b);
  assert.equal(retry.result, 'duplicate');
  assert.equal(retry.ledger.entries.length, 1);
  const done = reconcileOutcome(retry.ledger, outcome(a, 'accepted'), { policy });
  assert.equal(reconcileOutcome(done.ledger, outcome(a, 'accepted'), { policy }).result, 'duplicate');
});

test('§11-17 incompatibilidad de contratos: versión o campo desconocido fallan cerrado', () => {
  const v2 = { ...claudeSnapshot(), version: 'cuvee.telemetry.v2' };
  assert.throws(() => decide(req('housekeeping'), [v2]), TypeError);
  const extra = claudeSnapshot();
  extra.metrics.capacity.burstCredits = { state: 'unknown', reason: 'x' };
  assert.throws(() => validateSnapshot(extra), TypeError);
  assert.throws(() => validateCatalog({ ...catalog, version: 'cuvee.catalog.v2' }), TypeError);
  assert.throws(() => validatePolicy({ ...policy, weights: { ...policy.weights, cost: 0 } }), TypeError);
  assert.throws(() => decide({ ...req('housekeeping'), version: 'cuvee.request.v0' }, []), TypeError);
  const rec = run('S04-feature-balanced');
  const { ledger } = recordDecision(emptyLedger(), rec);
  assert.throws(() => reconcileOutcome(ledger, { ...outcome(rec, 'accepted'), version: 'cuvee.outcome.v2' }, { policy }), TypeError);
});

test('§11-18 restricciones de privacidad: datos sensibles excluyen al proveedor sin permiso', () => {
  const r = run('S02-security-sensitive-p0');
  assert.deepEqual(rejection(r, 'codex-astra'), { candidateId: 'codex-astra', gate: 'privacy', reason: 'private-data-not-allowed' });
  assert.equal(r.recommendation.candidateId, 'claude-opus');
  assert.ok(r.alternatives.every(a => a.provider === 'anthropic'));
});

test('§11-19 modelos nuevos o retirados: el nuevo declara su incertidumbre y el retirado se descarta', () => {
  const nova = { ...catalog.candidates[1], id: 'claude-nova', model: 'claude-nova-6', selectable: null };
  const fresh = withCandidates(cs => [...cs, nova]);
  const r = decide(req('feature-development', { requiredPermissions: ['read', 'write'] }), [claudeSnapshot()], { catalog: fresh });
  const n = ranked(r, 'claude-nova');
  assert.ok(n, 'el modelo nuevo es elegible: no se descarta por desconocido');
  assert.equal(r.recommendation.candidateId, 'claude-sonnet', 'ni gana por ser desconocido');
  assert.ok(n.score < r.recommendation.score);
  // Retirado: el consumidor lo declara no seleccionable y la sesión actual que lo usa no rompe.
  const retired = withCandidates(cs => cs.map(c => (c.id === 'claude-sonnet' ? { ...c, selectable: false } : c)));
  const current = { provider: 'anthropic', agent: 'claude-code', model: 'claude-sonnet-5-5' };
  const after = decide(req('feature-development', { requiredPermissions: ['read', 'write'], current }), [claudeSnapshot()],
    { catalog: retired });
  assert.equal(rejection(after, 'claude-sonnet').reason, 'not-selectable');
  assert.equal(after.recommendation.candidateId, 'claude-opus');
  assert.ok(after.authorization.reasons.includes('handoff-requires-existing-delegation'));
  // Un modelo ya ausente del catálogo como sesión actual tampoco rompe: es un traspaso.
  const gone = decide(req('housekeeping', { current: { ...current, model: 'claude-legacy-4' } }), [claudeSnapshot()]);
  assert.equal(gone.recommendation.factors.continuity.basis, 'same-agent');
  assert.ok(gone.authorization.reasons.includes('handoff-requires-existing-delegation'));
});

test('§11-20 caída de Conductor o de un proveedor: estado explícito, sin duplicar ni inventar salud', () => {
  // Orquestador caído: el resultado queda unknown, la entrada sigue abierta y repetir la
  // decisión no duplica el despacho; al volver se concilia con un resultado posterior.
  const rec = run('S04-feature-balanced');
  let { ledger } = recordDecision(emptyLedger(), rec);
  const lost = reconcileOutcome(ledger, outcome(rec, 'unknown'), { policy });
  assert.equal(lost.reconciliation.nextAction, 'reconcile');
  assert.equal(lost.ledger.entries[0].status, 'open');
  assert.equal(recordDecision(lost.ledger, rec).result, 'duplicate');
  ledger = reconcileOutcome(lost.ledger, outcome(rec, 'accepted', rec.recommendation, NOW + 2), { policy }).ledger;
  assert.equal(ledger.entries[0].status, 'closed');
  // Proveedor caído: Brix no tiene puerto de salud; el consumidor lo declara con selectable false
  // y la telemetría queda unavailable. El motor usa el otro proveedor con confianza baja.
  const down = withCandidates(cs => cs.map(c => (c.provider === 'anthropic' ? { ...c, selectable: false } : c)));
  const r = decide(req('bug-fix', { requiredPermissions: ['read', 'write'] }), [adapt('anthropic-usage-cost-api', null,
    { observedAt: NOW - MIN }), openaiUnavailable()], { catalog: down });
  assert.equal(r.recommendation.provider, 'openai');
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.rejected.filter(x => x.candidateId.startsWith('claude')).every(x => x.reason === 'not-selectable'));
  const all = withCandidates(cs => cs.map(c => ({ ...c, selectable: false })));
  const none = decide(req('bug-fix'), [], { catalog: all });
  assert.equal(none.status, 'no-eligible-candidate');
  assert.equal(none.authorization.authority, 'owner');
});

test('§11-21 diferencias de ciclo de renovación: 5 h frente a semanal según lo que falte para renovar', () => {
  const claudeFirst = run('S22-renewal-cycle-claude-first');
  const codexFirst = run('S23-renewal-cycle-codex-first');
  assert.equal(claudeFirst.recommendation.candidateId, 'claude-haiku');
  assert.equal(codexFirst.recommendation.candidateId, 'codex-luna');
  for (const r of [claudeFirst, codexFirst]) {
    const scores = [r.recommendation, ...r.alternatives].filter(x => ['claude-haiku', 'codex-luna'].includes(x.candidateId));
    assert.equal(scores.length, 2, 'ambos elegibles con el mismo uso del 50 %');
  }
  assert.ok(ranked(codexFirst, 'claude-haiku').score < codexFirst.recommendation.score);
});

test('presión con ritmo histórico conocido: reemplaza la heurística y cambia la decisión', () => {
  const r = run('S24-consumption-rate-known');
  assert.equal(r.recommendation.candidateId, 'codex-luna');
  assert.ok(ranked(r, 'claude-haiku'), 'Claude sigue elegible: el ritmo pesa en el puntaje, no descarta');
  const s = structuredClone(scenario('S24-consumption-rate-known').snapshots);
  s[0].metrics.consumption.rate = { state: 'unknown', reason: 'not-entered' };
  const without = run('S24-consumption-rate-known', { snapshots: s });
  assert.equal(without.recommendation.candidateId, 'claude-haiku');
  const withRate = recommend({ request: { ...scenario('S24-consumption-rate-known').request, category: 'housekeeping' },
    policy, catalog: withCandidates(cs => cs.filter(c => c.id === 'claude-haiku')),
    snapshots: scenario('S24-consumption-rate-known').snapshots, now: NOW });
  assert.match(withRate.recommendation.factors.pressure.basis, /five_hour=0\.5\(rate\)/);
});

test('presión con proyección de agotamiento conocida: prevalece sobre el ritmo y la heurística', () => {
  const r = run('S25-depletion-projection-known');
  assert.equal(r.recommendation.candidateId, 'codex-luna');
  assert.ok(ranked(r, 'claude-haiku'), 'Claude sigue elegible: la proyección pesa en el puntaje, no descarta');
  const only = withCandidates(cs => cs.filter(c => c.id === 'claude-haiku'));
  const s = scenario('S25-depletion-projection-known');
  const h = recommend({ request: s.request, policy, catalog: only, snapshots: s.snapshots, now: NOW });
  assert.match(h.recommendation.factors.pressure.basis, /five_hour=0\.25\(projection\)/);
  const never = structuredClone(s.snapshots);
  never[0].metrics.consumption.depletion.value = [{ window: 'five_hour', exhaustsAt: null }];
  never[0].metrics.consumption.rate = { state: 'known', value: [{ window: 'five_hour', percentPerHour: 500, sampleMs: MIN }],
    confidence: 'low', scope: 'account' };
  const n = recommend({ request: s.request, policy, catalog: only, snapshots: never, now: NOW });
  assert.match(n.recommendation.factors.pressure.basis, /five_hour=1\(projection\)/, 'la proyección manda sobre el ritmo');
  const without = structuredClone(s.snapshots);
  without[0].metrics.consumption.depletion = { state: 'unavailable', reason: 'single-sample-source' };
  assert.equal(run('S25-depletion-projection-known', { snapshots: without }).recommendation.candidateId, 'claude-haiku');
});

test('ritmo y proyección: la fuente manual puede aportarlos, vencidos no cuentan y el contrato los valida', () => {
  const manual = adapt('manual', { provider: 'openai', agent: 'codex', values: {
    'capacity.included': [{ window: 'weekly', usedPercent: 40, resetsAt: NOW + 2 * DAY, durationMs: 7 * DAY }],
    'consumption.rate': [{ window: 'weekly', percentPerHour: 2, sampleMs: DAY }],
    'consumption.depletion': [{ window: 'weekly', exhaustsAt: null }] } },
  { observedAt: NOW - MIN, evidenceRefs: ['fixture:manual-usage-history'] });
  assert.equal(manual.metrics.consumption.rate.confidence, 'low');
  assert.equal(manual.metrics.capacity.perModel.state, 'unknown');
  const stale = assessSnapshot({ ...claudeSnapshot({ rate: [{ window: 'five_hour', percentPerHour: 10, sampleMs: MIN }] }),
    observedAt: NOW - 60 * MIN }, NOW);
  assert.equal(stale.metrics.consumption.rate.state, 'stale');
  const bad = claudeSnapshot({ rate: [{ window: 'five_hour', percentPerHour: -1, sampleMs: MIN }] });
  assert.throws(() => validateSnapshot(bad), /percentPerHour debe ser un número >= 0/);
  const badModel = claudeSnapshot({ perModel: [{ model: 'claude-opus-5-5', window: 'w', usedPercent: 101, resetsAt: NOW + DAY }] });
  assert.throws(() => validateSnapshot(badModel), TypeError);
});

test('la matriz §11 de docs/cuvee.md enlaza solo pruebas y escenarios existentes', () => {
  const doc = readFileSync(new URL('../../docs/cuvee.md', import.meta.url), 'utf8');
  const section = doc.split('## Trazabilidad de escenarios mínimos (§11)')[1]?.split('\n## ')[0];
  assert.ok(section, 'docs/cuvee.md debe tener la sección de trazabilidad');
  const rows = section.split('\n').filter(l => /^\| \d{2} \|/.test(l));
  assert.deepEqual(rows.map(l => l.slice(2, 4)), Array.from({ length: 21 }, (_, i) => String(i + 1).padStart(2, '0')));
  const titles = new Set();
  for (const file of readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('.test.mjs'))) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const m of text.matchAll(/^test\('([^']+)'/gm)) titles.add(m[1]);
  }
  const ids = new Set(corpus().scenarios.map(s => s.id));
  const refs = cell => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);
  for (const row of rows) {
    // Columnas: | # | caso | prueba observable | escenario | qué se comprueba |
    const cells = row.split(' | ');
    assert.equal(cells.length, 5, `la fila ${row.slice(2, 4)} debe tener cinco columnas`);
    const tests = refs(cells[2]);
    assert.ok(tests.length > 0, `la fila ${row.slice(2, 4)} debe enlazar una prueba observable`);
    for (const t of tests) assert.ok(titles.has(t), `prueba inexistente: ${t}`);
    for (const s of refs(cells[3])) assert.ok(ids.has(s), `escenario inexistente: ${s}`);
  }
});
