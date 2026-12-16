import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { simulate, perturb } from '../../packages/cli/cuvee/simulate.mjs';
import { corpus } from './fixtures/scenarios.mjs';

const read = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const policy = read('../../packages/cli/cuvee/default-policy.json');
const catalog = read('./fixtures/catalog.json');

test('los pesos 30/20/20/15/10/5 cumplen todo el corpus sin violar invariantes', () => {
  const report = simulate({ policy, catalog, corpus: corpus() });
  assert.equal(report.version, 'cuvee.simulation.v1');
  assert.deepEqual(report.weights, { capacity: 30, pressure: 20, fit: 20, quality: 15, continuity: 10, availability: 5 });
  const failed = report.results.filter(r => !r.pass);
  assert.deepEqual(failed.map(r => [r.id, r.mismatches]), []);
  assert.equal(report.results.length, corpus().scenarios.length);
  assert.deepEqual(report.invariants.violations, []);
  assert.equal(report.verdict, 'validated');
});

test('el reporte incluye sensibilidad ±5 y una comparación con pesos uniformes', () => {
  const report = simulate({ policy, catalog, corpus: corpus() });
  assert.equal(report.sensitivity.delta, 5);
  assert.equal(report.sensitivity.perturbations, 12);
  assert.ok(Array.isArray(report.sensitivity.flips));
  assert.ok(report.sensitivity.stableScenarios <= report.results.length);
  assert.deepEqual(Object.keys(report.comparison), ['uniform']);
  // El corpus discrimina: los pesos uniformes no reproducen la prioridad de capacidad sobre aptitud.
  assert.deepEqual(report.comparison.uniform.failed, ['S16-capacity-over-fit']);
  assert.deepEqual(report.sensitivity.flips, []);
  assert.equal(report.sensitivity.stableScenarios, report.results.length);
});

test('ponderaciones alternativas fallan escenarios concretos', () => {
  const failing = weights => simulate({ policy: { ...policy, weights }, catalog, corpus: corpus() })
    .results.filter(r => !r.pass).map(r => r.id);
  assert.deepEqual(failing({ capacity: 20, pressure: 20, fit: 30, quality: 15, continuity: 10, availability: 5 }),
    ['S16-capacity-over-fit']);
  assert.deepEqual(failing({ capacity: 40, pressure: 30, fit: 0, quality: 15, continuity: 10, availability: 5 }),
    ['S17-fit-avoids-overkill']);
});

test('la simulación es determinista', () => {
  assert.deepEqual(simulate({ policy, catalog, corpus: corpus() }), simulate({ policy, catalog, corpus: corpus() }));
});

test('una expectativa incumplida hace fallar la validación con el detalle', () => {
  const c = corpus();
  c.scenarios[0].expect.candidateId = 'claude-opus';
  const report = simulate({ policy, catalog, corpus: c });
  assert.equal(report.verdict, 'failed');
  assert.deepEqual(report.results[0].mismatches, [{ field: 'candidateId', expected: 'claude-opus', actual: 'claude-haiku' }]);
});

test('los pesos que ignoran el ajuste no validan el corpus', () => {
  const noFit = { ...policy, weights: { capacity: 40, pressure: 30, fit: 0, quality: 15, continuity: 10, availability: 5 } };
  const report = simulate({ policy: noFit, catalog, corpus: corpus() });
  assert.equal(report.verdict, 'failed');
});

test('perturb mantiene enteros que suman 100 y respeta el rango', () => {
  for (const f of ['capacity', 'pressure', 'fit', 'quality', 'continuity', 'availability'])
    for (const d of [-5, 5]) {
      const w = perturb(policy.weights, f, d);
      assert.equal(Object.values(w).reduce((a, b) => a + b, 0), 100);
      assert.ok(Object.values(w).every(n => Number.isInteger(n) && n >= 0));
      assert.equal(w[f], policy.weights[f] + d);
    }
  assert.equal(perturb({ ...policy.weights }, 'continuity', -10).continuity, 0);
});

test('un corpus inválido se rechaza', () => {
  assert.throws(() => simulate({ policy, catalog, corpus: { version: 'x', now: 1, scenarios: [] } }), TypeError);
  const c = corpus();
  c.scenarios[1].id = c.scenarios[0].id;
  assert.throws(() => simulate({ policy, catalog, corpus: c }), /único/);
});
