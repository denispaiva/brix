// Contraejemplos: demuestran el orden de las compuertas, que ninguna compuerta se compensa con
// puntaje y que cada peso aprobado cambia decisiones cuando corresponde.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recommend, GATES } from '../../packages/cli/cuvee/engine.mjs';
import { NOW, claudeSnapshot, codexManual, corpus } from './fixtures/scenarios.mjs';

const read = rel => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const policy = read('../../packages/cli/cuvee/default-policy.json');
const fixtureCatalog = read('./fixtures/catalog.json');

const candidate = (patch = {}) => ({
  id: 'x', provider: 'anthropic', agent: 'claude-code', model: 'model-x', class: 'balanced', efforts: ['medium', 'high'],
  costBasis: 'subscription-included', incrementalUsd: 0, relativeCost: 1, allowsPrivateData: true,
  permissions: ['read', 'write'], latency: 'fast', selectable: true, ...patch,
});
const catalogOf = (...candidates) => ({ version: 'cuvee.catalog.v1',
  provenance: { source: 'fixture', declaredBy: 'brix-tests' }, candidates });
const request = (patch = {}) => ({ version: 'cuvee.request.v1', taskId: 't-x', category: 'feature-development',
  risk: 'P2', sensitive: false, signals: [], requiredPermissions: ['read', 'write'], mode: 'recommend', ...patch });

test('orden de compuertas: con todas las fallas, se informa la primera; al corregirla aparece la siguiente', () => {
  assert.deepEqual(GATES, ['security', 'privacy', 'permissions', 'cost', 'capacity']);
  const exhausted = [claudeSnapshot({ fiveHour: 100 })];
  const steps = [
    [{ selectable: false, class: 'economy', allowsPrivateData: false, permissions: ['read'], costBasis: 'pay-per-token', incrementalUsd: null },
      'security', 'not-selectable'],
    [{ class: 'economy', allowsPrivateData: false, permissions: ['read'], costBasis: 'pay-per-token', incrementalUsd: null },
      'security', 'class-below-required'],
    [{ allowsPrivateData: false, permissions: ['read'], costBasis: 'pay-per-token', incrementalUsd: null },
      'privacy', 'private-data-not-allowed'],
    [{ permissions: ['read'], costBasis: 'pay-per-token', incrementalUsd: null }, 'permissions', 'missing:write'],
    [{ costBasis: 'pay-per-token', incrementalUsd: null }, 'cost', 'pay-per-token-not-authorized'],
    [{}, 'capacity', 'included-capacity-exhausted'],
  ];
  for (const [patch, gate, reason] of steps) {
    const r = recommend({ request: request({ sensitive: true }), policy, catalog: catalogOf(candidate(patch)),
      snapshots: exhausted, now: NOW });
    assert.deepEqual(r.rejected, [{ candidateId: 'x', gate, reason }], JSON.stringify(patch));
    assert.equal(r.recommendation, null);
  }
  const ok = recommend({ request: request({ sensitive: true }), policy, catalog: catalogOf(candidate()),
    snapshots: [claudeSnapshot()], now: NOW });
  assert.equal(ok.recommendation.candidateId, 'x');
});

test('ninguna compuerta se compensa con puntaje: el mejor candidato posible queda fuera si falla privacidad', () => {
  const best = candidate({ id: 'best', allowsPrivateData: false, model: 'claude-sonnet-5-5' });
  const weak = candidate({ id: 'weak', provider: 'openai', agent: 'codex', model: 'weak', latency: 'slow', class: 'frontier' });
  const snapshots = [claudeSnapshot({ fiveHour: 0, sevenDay: 0 })];
  const current = { provider: 'anthropic', agent: 'claude-code', model: 'claude-sonnet-5-5' };
  const quality = { 'feature-development': { best: { accepted: 50, total: 50 }, weak: { accepted: 0, total: 50 } } };
  const open = recommend({ request: request({ current }), policy, catalog: catalogOf(best, weak), snapshots, now: NOW, quality });
  assert.equal(open.recommendation.candidateId, 'best');
  assert.ok(open.recommendation.score > open.alternatives[0].score + 50);
  const gated = recommend({ request: request({ current, sensitive: true }), policy, catalog: catalogOf(best, weak),
    snapshots, now: NOW, quality });
  assert.equal(gated.recommendation.candidateId, 'weak');
  assert.deepEqual(gated.rejected, [{ candidateId: 'best', gate: 'privacy', reason: 'private-data-not-allowed' }]);
  assert.equal(gated.alternatives.length, 0);
});

test('capacidad 30 sobre aptitud 20: con los pesos intercambiados la decisión cambia', () => {
  const s = corpus().scenarios.find(x => x.id === 'S16-capacity-over-fit');
  const approved = recommend({ request: s.request, policy, catalog: fixtureCatalog, snapshots: s.snapshots, now: NOW });
  assert.equal(approved.recommendation.candidateId, 'codex-astra');
  const swapped = { ...policy, weights: { ...policy.weights, capacity: 20, fit: 30 } };
  const r = recommend({ request: s.request, policy: swapped, catalog: fixtureCatalog, snapshots: s.snapshots, now: NOW });
  assert.equal(r.recommendation.candidateId, 'claude-sonnet');
});

test('presión/renovación decide entre capacidades iguales: gana la ventana que se renueva antes', () => {
  const claude = candidate({ id: 'claude' });
  const codex = candidate({ id: 'codex', provider: 'openai', agent: 'codex', model: 'model-y' });
  const cat = catalogOf(claude, codex);
  const run = (snapshots, p = policy) => recommend({ request: request(), policy: p, catalog: cat, snapshots, now: NOW });
  // Ambos al 70 %. Claude se renueva en 270 de 300 min; Codex en 30 min de una semana.
  const a = run([claudeSnapshot({ fiveHour: 70, sevenDay: 10, fiveHourResetMin: 270 }), codexManual(70, 30)]);
  assert.equal(a.recommendation.candidateId, 'codex');
  // Misma capacidad (0,3 × 30 = 9) en ambos; la diferencia proviene de la presión/renovación.
  assert.equal(a.recommendation.factors.capacity.contribution, 9);
  assert.equal(a.recommendation.factors.pressure.contribution, 20);
  // Renovaciones invertidas: Claude en 30 min, Codex en 6 días.
  const b = run([claudeSnapshot({ fiveHour: 70, sevenDay: 10, fiveHourResetMin: 30 }), codexManual(70, 6 * 1440)]);
  assert.equal(b.recommendation.candidateId, 'claude');
  // Sin peso de presión, la capacidad empata y decide el orden del catálogo: la presión era la causa.
  const noPressure = { ...policy, weights: { ...policy.weights, pressure: 0, capacity: 50 } };
  const c = run([claudeSnapshot({ fiveHour: 70, sevenDay: 10, fiveHourResetMin: 270 }), codexManual(70, 30)], noPressure);
  assert.equal(c.recommendation.candidateId, 'claude');
  assert.equal(c.recommendation.score, c.alternatives[0].score);
});

test('cada factor aporta exactamente peso × puntaje', () => {
  const r = recommend({ request: request(), policy, catalog: catalogOf(candidate()),
    snapshots: [claudeSnapshot()], now: NOW });
  let total = 0;
  for (const [name, f] of Object.entries(r.recommendation.factors)) {
    assert.equal(f.weight, policy.weights[name]);
    assert.equal(f.contribution, Math.round(f.weight * f.score * 10_000) / 10_000);
    total += f.contribution;
  }
  assert.equal(Math.round(total * 10_000) / 10_000, r.recommendation.score);
});
