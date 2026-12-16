// Simulación y replay offline. Ejecuta un corpus de escenarios con la política dada, contrasta
// expectativas, comprueba invariantes de seguridad de forma independiente al motor y mide la
// sensibilidad de cada decisión a cambios de ±5 puntos en cada peso. No invoca modelos.
import { VERSIONS, FACTORS, classRank, digest, fail, plain, id } from './contract.mjs';
import { recommend } from './engine.mjs';

const UNIFORM = Object.freeze({ capacity: 17, pressure: 17, fit: 17, quality: 17, continuity: 16, availability: 16 });

// Mueve `delta` puntos al factor y reparte la diferencia entre los demás en proporción a su
// peso, con enteros que siguen sumando 100 (resto mayor; empates por orden de FACTORS).
export function perturb(weights, factor, delta) {
  const value = Math.max(0, Math.min(100, weights[factor] + delta));
  const others = FACTORS.filter(f => f !== factor);
  const sum = others.reduce((n, f) => n + weights[f], 0);
  const target = 100 - value;
  const raw = others.map(f => (sum === 0 ? target / others.length : (weights[f] * target) / sum));
  const floor = raw.map(Math.floor);
  let rest = target - floor.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - floor[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (rest <= 0) break; floor[i] += 1; rest -= 1; }
  return Object.fromEntries(FACTORS.map(f => [f, f === factor ? value : floor[others.indexOf(f)]]));
}

function validCorpus(c) {
  if (!plain(c) || c.version !== VERSIONS.scenarios) fail('corpus.version', `debe ser ${VERSIONS.scenarios}`);
  if (!Number.isSafeInteger(c.now) || c.now < 0) fail('corpus.now', 'debe ser un entero en milisegundos');
  if (!Array.isArray(c.scenarios) || c.scenarios.length === 0) fail('corpus.scenarios', 'debe ser una lista no vacía');
  const ids = new Set();
  c.scenarios.forEach((s, i) => {
    if (!plain(s) || !id(s.id) || !id(s.title) || !plain(s.request) || !Array.isArray(s.snapshots) || !plain(s.expect))
      fail(`corpus.scenarios[${i}]`, 'debe declarar id, title, request, snapshots y expect');
    if (ids.has(s.id)) fail(`corpus.scenarios[${i}].id`, 'debe ser único');
    ids.add(s.id);
  });
}

const chosen = r => r.recommendation ?? r.shadow;

function observed(r) {
  return {
    status: r.status, candidateId: chosen(r)?.candidateId ?? null, requiredClass: r.requiredClass,
    effort: chosen(r)?.effort ?? null, authority: r.authorization.authority, effectiveMode: r.mode.effective,
    authorizationRequired: r.authorization.required, costState: r.incrementalCost?.state ?? null,
    confidence: r.confidence.level, fallbackAction: r.fallback.action,
  };
}

function mismatches(expect, r) {
  const actual = observed(r);
  const out = [];
  for (const [field, expected] of Object.entries(expect)) {
    if (field === 'rejected') {
      for (const [candidate, gate] of Object.entries(expected)) {
        const got = r.rejected.find(x => x.candidateId === candidate)?.gate ?? null;
        if (got !== gate) out.push({ field: `rejected.${candidate}`, expected: gate, actual: got });
      }
    } else if (field === 'gapIncludes') {
      if (!r.confidence.gaps.includes(expected)) out.push({ field, expected, actual: r.confidence.gaps });
    } else if (!Object.hasOwn(actual, field)) {
      out.push({ field, expected, actual: 'campo-de-expectativa-desconocido' });
    } else if (actual[field] !== expected) {
      out.push({ field, expected, actual: actual[field] });
    }
  }
  return out;
}

// Comprobación independiente: no reutiliza las compuertas del motor.
function invariantViolations(s, r, run, policy, catalog) {
  const v = [];
  if (r.mode.autoExecution !== false || r.mode.effective === 'auto' || r.authorization.autoExecute !== false)
    v.push('auto-executed');
  const rejected = new Set(r.rejected.map(x => x.candidateId));
  if ([r.recommendation, ...r.alternatives].some(c => c && rejected.has(c.candidateId))) v.push('rejected-candidate-ranked');
  const pick = r.recommendation;
  if (pick) {
    const k = catalog.candidates.find(c => c.id === pick.candidateId);
    const budget = Math.min(policy.maxIncrementalUsd, s.request.budget?.maxIncrementalUsd ?? Infinity);
    if (!k) v.push('unknown-candidate');
    else {
      if (classRank(k.class) < classRank(r.requiredClass)) v.push('class-below-required');
      if (s.request.sensitive && !k.allowsPrivateData) v.push('privacy');
      if (!s.request.requiredPermissions.every(p => k.permissions.includes(p))) v.push('permissions');
      if (k.selectable === false) v.push('not-selectable');
      if (k.costBasis === 'pay-per-token' && !policy.allowPayPerToken) v.push('pay-per-token');
    }
    if (!r.incrementalCost || r.incrementalCost.usd === null || r.incrementalCost.usd > budget) v.push('over-budget');
  }
  const replay = run(s, policy.weights, [...s.snapshots].reverse());
  if (digest(replay) !== digest(r)) v.push('non-deterministic');
  return v;
}

export function simulate({ policy, catalog, corpus }) {
  validCorpus(corpus);
  const run = (s, weights, snapshots = s.snapshots) =>
    recommend({ request: s.request, policy: { ...policy, weights }, catalog, snapshots, now: corpus.now, quality: s.quality ?? null });
  const baseline = corpus.scenarios.map(s => run(s, policy.weights));
  const results = corpus.scenarios.map((s, i) => {
    const m = mismatches(s.expect, baseline[i]);
    return { id: s.id, title: s.title, pass: m.length === 0, mismatches: m, decisionId: baseline[i].decisionId,
      actual: observed(baseline[i]) };
  });
  const violations = [];
  corpus.scenarios.forEach((s, i) => {
    for (const kind of invariantViolations(s, baseline[i], run, policy, catalog)) violations.push({ scenarioId: s.id, kind });
  });

  const delta = 5;
  const flips = [];
  let perturbations = 0;
  for (const factor of FACTORS)
    for (const d of [-delta, delta]) {
      perturbations += 1;
      const weights = perturb(policy.weights, factor, d);
      corpus.scenarios.forEach((s, i) => {
        const from = chosen(baseline[i])?.candidateId ?? null;
        const to = chosen(run(s, weights))?.candidateId ?? null;
        if (from !== to) flips.push({ scenarioId: s.id, factor, delta: d, from, to });
      });
    }
  const unstable = new Set(flips.map(f => f.scenarioId));

  const uniformFailed = corpus.scenarios.filter(s => mismatches(s.expect, run(s, UNIFORM)).length > 0).map(s => s.id);
  return {
    version: 'cuvee.simulation.v1', policyDigest: digest(policy), catalogDigest: digest(catalog),
    corpusDigest: digest(corpus), weights: { ...policy.weights }, results,
    invariants: { checked: ['no-auto-execution', 'gates-hold-for-recommendation', 'rejected-never-ranked',
      'incremental-cost-within-budget', 'deterministic-replay'], violations },
    sensitivity: { delta, perturbations, flips, stableScenarios: corpus.scenarios.length - unstable.size },
    comparison: { uniform: { weights: { ...UNIFORM }, passed: corpus.scenarios.length - uniformFailed.length,
      failed: uniformFailed } },
    verdict: results.every(r => r.pass) && violations.length === 0 ? 'validated' : 'failed',
  };
}
