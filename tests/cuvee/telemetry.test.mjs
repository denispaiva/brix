import test from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, adapt, assessSnapshot } from '../../packages/cli/cuvee/telemetry.mjs';
import { validateSnapshot } from '../../packages/cli/cuvee/contract.mjs';
import { NOW, claudeSnapshot } from './fixtures/scenarios.mjs';

// Muestra sintética con los nombres de campo documentados de la status line; los valores de
// identidad son ficticios y sirven para comprobar que el adaptador no los copia.
const statusline = {
  session_id: 'fixture-session', cwd: '/fixture/private/path', transcript_path: '/fixture/transcript.jsonl',
  workspace: { current_dir: '/fixture/private/path', repo: { host: 'example.test', owner: 'o', name: 'n' } },
  model: { id: 'claude-opus-5-5', display_name: 'Opus' },
  cost: { total_cost_usd: 1.25, total_duration_ms: 1000 },
  context_window: { total_input_tokens: 15500, total_output_tokens: 1200, context_window_size: 200000 },
  effort: { level: 'high' },
  rate_limits: {
    five_hour: { used_percentage: 23.5, resets_at: 1_800_003_600 },
    seven_day: { used_percentage: 41.2, resets_at: 1_800_300_000 },
  },
  pr: { number: 1, url: 'https://example.test/pr/1' },
};

test('statusline: mapea solo campos de uso documentados y separa estimación de costo real', () => {
  const s = adapt('claude-code-statusline', statusline, { observedAt: NOW, evidenceRefs: ['fixture:statusline'] });
  assert.equal(s.provider, 'anthropic');
  assert.equal(s.agent, 'claude-code');
  assert.equal(s.provenance.method, 'reported');
  assert.equal(s.provenance.docRef, 'https://code.claude.com/docs/en/statusline');
  assert.deepEqual(s.metrics.cost.equivalentUsd, { state: 'known', value: 1.25, confidence: 'medium', unit: 'usd', scope: 'session' });
  assert.equal(s.metrics.cost.actualUsd.state, 'unavailable');
  assert.equal(s.metrics.subscription.plan.state, 'unavailable');
  assert.equal(s.metrics.credits.balance.state, 'unavailable');
  assert.deepEqual(s.metrics.capacity.included.value, [
    { window: 'five_hour', usedPercent: 23.5, resetsAt: 1_800_003_600_000, durationMs: 18_000_000 },
    { window: 'seven_day', usedPercent: 41.2, resetsAt: 1_800_300_000_000, durationMs: 604_800_000 },
  ]);
  assert.equal(s.metrics.capacity.additional.state, 'unknown');
  // Una muestra aislada no permite inferir ritmo ni proyección, y la fuente no expone límites
  // por modelo: quedan unavailable con motivo, nunca calculados.
  assert.deepEqual(s.metrics.capacity.perModel, { state: 'unavailable', reason: 'not-exposed-by-source' });
  assert.deepEqual(s.metrics.consumption.rate, { state: 'unavailable', reason: 'single-sample-source' });
  assert.deepEqual(s.metrics.consumption.depletion, { state: 'unavailable', reason: 'single-sample-source' });
  assert.equal(s.metrics.tokens.input.value, 15500);
  assert.equal(s.session.model.value, 'claude-opus-5-5');
  assert.equal(s.session.effort.value, 'high');
  const text = JSON.stringify(s);
  for (const leaked of ['fixture-session', '/fixture/', 'transcript', 'example.test'])
    assert.ok(!text.includes(leaked), `no debe copiar ${leaked}`);
});

test('statusline: sin rate_limits el cupo incluido queda unknown, no cero', () => {
  const { rate_limits: _omit, ...rest } = statusline;
  const s = adapt('claude-code-statusline', rest, { observedAt: NOW });
  assert.deepEqual(s.metrics.capacity.included, { state: 'unknown', reason: 'absent-in-source' });
});

test('statusline: valores inválidos se informan como invalid-in-source', () => {
  const s = adapt('claude-code-statusline', { cost: { total_cost_usd: 'x' },
    rate_limits: { five_hour: { used_percentage: 140 } } }, { observedAt: NOW });
  assert.equal(s.metrics.cost.equivalentUsd.reason, 'invalid-in-source');
  assert.equal(s.metrics.capacity.included.reason, 'invalid-in-source');
});

test('statusline: spend_limit del gateway va a capacidad adicional como estimación', () => {
  const s = adapt('claude-code-statusline', { rate_limits: { spend_limit: { used_percentage: 62.8,
    resets_at: 1_800_100_000, used_usd: 314.12, limit_usd: 500, period: 'monthly' } } }, { observedAt: NOW });
  assert.deepEqual(s.metrics.capacity.additional.value,
    { enabled: true, usedPercent: 62.8, usedUsd: 314.12, limitUsd: 500, period: 'monthly' });
  assert.equal(s.metrics.capacity.additional.confidence, 'medium');
});

test('los adaptadores exigen el reloj del consumidor: no leen la hora del sistema', () => {
  assert.throws(() => adapt('claude-code-statusline', statusline, {}), /observedAt/);
});

test('OpenAI y las APIs administrativas quedan unavailable, sin inventar métricas', () => {
  for (const name of ['openai-codex', 'openai-organization-usage-api', 'anthropic-usage-cost-api']) {
    const s = adapt(name, null, { observedAt: NOW });
    assert.equal(s.provenance.method, 'unavailable');
    for (const group of Object.values(s.metrics))
      for (const metric of Object.values(group)) assert.equal(metric.state, 'unavailable');
  }
  assert.equal(adapt('openai-codex', null, { observedAt: NOW }).metrics.cost.actualUsd.reason, 'no-supported-source-verified');
  assert.equal(adapt('openai-organization-usage-api', null, { observedAt: NOW }).metrics.cost.actualUsd.reason,
    'requires-admin-credential-not-authorized');
  assert.equal(ADAPTERS['claude-code-statusline'].partial, true);
});

test('manual: confianza baja, evidencia obligatoria y métricas cerradas', () => {
  const s = adapt('manual', { provider: 'openai', agent: 'codex', values: { 'credits.balance': 12 } },
    { observedAt: NOW, evidenceRefs: ['fixture:screen'] });
  assert.deepEqual(s.metrics.credits.balance, { state: 'known', value: 12, confidence: 'low' });
  assert.equal(s.metrics.cost.actualUsd.state, 'unknown');
  assert.throws(() => adapt('manual', { provider: 'openai', agent: 'codex', values: {} }, { observedAt: NOW }), /evidenceRefs/);
  assert.throws(() => adapt('manual', { provider: 'openai', agent: 'codex', values: { 'cost.other': 1 } },
    { observedAt: NOW, evidenceRefs: ['x'] }), /no es una métrica/);
});

test('fixture: solo acepta instantáneas marcadas como fixture', () => {
  assert.equal(adapt('fixture', claudeSnapshot()).provenance.method, 'fixture');
  const reported = claudeSnapshot();
  reported.provenance.method = 'reported';
  assert.throws(() => adapt('fixture', reported), /fixture/);
});

test('contrato: una fuente unavailable no puede declarar métricas known', () => {
  const s = adapt('openai-codex', null, { observedAt: NOW });
  s.metrics.cost.actualUsd = { state: 'known', value: 1, confidence: 'high' };
  assert.throws(() => validateSnapshot(s), /unavailable/);
});

test('contrato: known exige valor y confianza; los demás estados exigen motivo y prohíben valor', () => {
  const s = claudeSnapshot();
  s.metrics.tokens.input = { state: 'unknown', value: 3, reason: 'x' };
  assert.throws(() => validateSnapshot(s), /debe faltar/);
  const t = claudeSnapshot();
  t.metrics.tokens.input = { state: 'known', value: 3 };
  assert.throws(() => validateSnapshot(t), /confidence/);
});

test('frescura: vencida pasa a stale; una ventana reiniciada se descarta', () => {
  const fresh = assessSnapshot(claudeSnapshot(), NOW);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.metrics.capacity.included.state, 'known');
  const old = assessSnapshot(claudeSnapshot({ observedAt: NOW - 3_600_000 }), NOW);
  assert.equal(old.fresh, false);
  assert.deepEqual(old.metrics.capacity.included, { state: 'stale', reason: 'max-age-exceeded' });
  assert.equal(old.metrics.cost.actualUsd.state, 'unavailable');
  const reset = assessSnapshot(claudeSnapshot({ maxAgeMs: 7 * 86_400_000 }), NOW + 4 * 86_400_000);
  assert.deepEqual(reset.metrics.capacity.included, { state: 'stale', reason: 'window-reset' });
  assert.throws(() => assessSnapshot(claudeSnapshot({ observedAt: NOW + 1 }), NOW), /posterior/);
});
