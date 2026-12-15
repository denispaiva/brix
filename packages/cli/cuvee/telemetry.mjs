// Telemetría: adaptadores explícitos (puertos) y evaluación de frescura. Funciones puras: un
// adaptador recibe un documento que el consumidor ya obtuvo y devuelve una instantánea
// cuvee.telemetry.v1. Ningún adaptador lee archivos, entorno, credenciales, cookies ni estado
// privado de aplicaciones.
import { VERSIONS, METRIC_LAYOUT, digest, fail, plain, validateSnapshot, id } from './contract.mjs';

const known = (value, confidence, extra = {}) => ({ state: 'known', value, confidence, ...extra });
const unknown = reason => ({ state: 'unknown', reason });
const unavailable = reason => ({ state: 'unavailable', reason });

function allMetrics(make) {
  return Object.fromEntries(Object.entries(METRIC_LAYOUT).map(([group, names]) =>
    [group, Object.fromEntries(names.map(name => [name, make(group, name)]))]));
}

function options(opts, adapter) {
  if (!plain(opts)) fail(`${adapter} options`, 'debe ser un objeto');
  const { observedAt, maxAgeMs = 300_000, evidenceRefs = [] } = opts;
  if (!Number.isSafeInteger(observedAt) || observedAt < 0)
    fail(`${adapter} options.observedAt`, 'debe aportarlo el consumidor como entero en milisegundos');
  if (!Array.isArray(evidenceRefs) || !evidenceRefs.every(id)) fail(`${adapter} options.evidenceRefs`, 'debe ser una lista de identificadores');
  return { observedAt, maxAgeMs, evidenceRefs: [...evidenceRefs] };
}

const num = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const STATUSLINE_DOC = 'https://code.claude.com/docs/en/statusline';

// Entrada estándar de la status line de Claude Code, según STATUSLINE_DOC (verificada el
// 2026-12-15). Es una fuente parcial: solo se leen campos de uso; se ignoran identidad de sesión,
// rutas, transcript, repositorio, PR y worktree.
function fromStatusline(input, opts) {
  const o = options(opts, 'claude-code-statusline');
  if (!plain(input)) fail('statusline input', 'debe ser el objeto JSON que Claude Code entrega por stdin');
  const cw = plain(input.context_window) ? input.context_window : {};
  const tokens = (value) => num(value) ? known(value, 'medium', { unit: 'tokens', scope: 'session' })
    : unknown(value === undefined || value === null ? 'absent-in-source' : 'invalid-in-source');
  const metrics = allMetrics(() => null);
  metrics.subscription.plan = unavailable('not-exposed-by-source');
  metrics.subscription.fixedFeeUsd = unavailable('not-exposed-by-source');
  metrics.tokens.input = tokens(cw.total_input_tokens);
  metrics.tokens.output = tokens(cw.total_output_tokens);
  metrics.credits.balance = unavailable('not-exposed-by-source');
  metrics.credits.consumed = unavailable('not-exposed-by-source');
  metrics.cost.actualUsd = unavailable('source-reports-estimates-only');
  const cost = input.cost?.total_cost_usd;
  // Documentado como estimación del cliente a precio de lista que puede diferir de la factura.
  metrics.cost.equivalentUsd = num(cost) ? known(cost, 'medium', { unit: 'usd', scope: 'session' })
    : unknown(cost === undefined ? 'absent-in-source' : 'invalid-in-source');
  const rl = plain(input.rate_limits) ? input.rate_limits : null;
  const windows = [];
  let invalid = false;
  // Duración de cada ventana según su nombre documentado («5-hour or 7-day rate limit»).
  const DURATION = { five_hour: 5 * 3_600_000, seven_day: 7 * 86_400_000 };
  for (const name of ['five_hour', 'seven_day']) {
    const w = rl?.[name];
    if (w === undefined) continue;
    if (!plain(w) || !num(w.used_percentage) || w.used_percentage > 100 ||
        !(w.resets_at === undefined || num(w.resets_at))) { invalid = true; continue; }
    windows.push({ window: name, usedPercent: w.used_percentage,
      resetsAt: w.resets_at === undefined ? null : Math.round(w.resets_at * 1000), durationMs: DURATION[name] });
  }
  // rate_limits falta fuera de Pro, Max y Ultra o antes de la primera respuesta, según la doc.
  metrics.capacity.included = windows.length ? known(windows, 'high', { unit: 'percent', scope: 'account' })
    : unknown(invalid ? 'invalid-in-source' : 'absent-in-source');
  const sl = rl?.spend_limit;
  if (plain(sl) && num(sl.used_percentage)) {
    const value = { enabled: true, usedPercent: sl.used_percentage };
    if (num(sl.used_usd)) value.usedUsd = sl.used_usd;
    if (num(sl.limit_usd)) value.limitUsd = sl.limit_usd;
    if (id(sl.period)) value.period = sl.period;
    // El gasto del gateway se estima por conteo de tokens; no es un importe facturado.
    metrics.capacity.additional = known(value, 'medium', { unit: 'percent', scope: 'account' });
  } else {
    metrics.capacity.additional = unknown(sl === undefined ? 'absent-in-source' : 'invalid-in-source');
  }
  // La status line no expone límites por modelo ni historial: una sola muestra no permite medir
  // ritmo ni proyectar agotamiento, y no se infieren.
  metrics.capacity.perModel = unavailable('not-exposed-by-source');
  metrics.consumption.rate = unavailable('single-sample-source');
  metrics.consumption.depletion = unavailable('single-sample-source');
  const model = input.model?.id;
  const effort = input.effort?.level;
  return validateSnapshot({
    version: VERSIONS.telemetry, provider: 'anthropic', agent: 'claude-code',
    observedAt: o.observedAt, maxAgeMs: o.maxAgeMs,
    provenance: { adapter: 'claude-code-statusline@1', method: 'reported', source: 'claude-code-statusline-stdin',
      docRef: STATUSLINE_DOC, evidenceRefs: o.evidenceRefs },
    metrics,
    session: {
      model: id(model) ? known(model, 'high') : unknown('absent-in-source'),
      effort: id(effort) ? known(effort, 'high') : unknown('absent-in-source'),
    },
  });
}

// Observación manual cargada por una persona (por ejemplo, desde una pantalla de uso). Su
// confianza es siempre baja.
function fromManual(input, opts) {
  const o = options(opts, 'manual');
  if (!plain(input) || !id(input.provider) || !id(input.agent) || !plain(input.values))
    fail('manual input', 'debe declarar provider, agent y values');
  const used = new Set();
  const metrics = allMetrics((group, name) => {
    const key = `${group}.${name}`;
    if (!Object.hasOwn(input.values, key)) return unknown('not-entered');
    used.add(key);
    return known(input.values[key], 'low');
  });
  for (const key of Object.keys(input.values)) if (!used.has(key)) fail(`manual input.values.${key}`, 'no es una métrica');
  if (o.evidenceRefs.length === 0) fail('manual options.evidenceRefs', 'debe indicar dónde se leyeron los valores');
  return validateSnapshot({ version: VERSIONS.telemetry, provider: input.provider, agent: input.agent,
    observedAt: o.observedAt, maxAgeMs: o.maxAgeMs,
    provenance: { adapter: 'manual@1', method: 'manual', source: 'manual-observation', evidenceRefs: o.evidenceRefs },
    metrics });
}

function fromFixture(input) {
  const snapshot = validateSnapshot(structuredClone(input));
  if (snapshot.provenance.method !== 'fixture') fail('fixture input.provenance.method', 'debe ser fixture');
  return snapshot;
}

function unavailableAdapter({ adapterId, provider, agent, reason, docRef, source }) {
  return (_input, opts) => {
    const o = options(opts, adapterId);
    return validateSnapshot({ version: VERSIONS.telemetry, provider, agent,
      observedAt: o.observedAt, maxAgeMs: o.maxAgeMs,
      provenance: { adapter: `${adapterId}@1`, method: 'unavailable', source, evidenceRefs: o.evidenceRefs,
        ...(docRef ? { docRef } : {}) },
      metrics: allMetrics(() => unavailable(reason)) });
  };
}

export const ADAPTERS = Object.freeze({
  'claude-code-statusline': Object.freeze({ id: 'claude-code-statusline', provider: 'anthropic', agent: 'claude-code',
    kind: 'reported', partial: true, docRef: STATUSLINE_DOC, toSnapshot: fromStatusline }),
  manual: Object.freeze({ id: 'manual', provider: null, agent: null, kind: 'manual', partial: true,
    docRef: null, toSnapshot: fromManual }),
  fixture: Object.freeze({ id: 'fixture', provider: null, agent: null, kind: 'fixture', partial: false,
    docRef: null, toSnapshot: fromFixture }),
  'anthropic-usage-cost-api': Object.freeze({ id: 'anthropic-usage-cost-api', provider: 'anthropic', agent: 'api',
    kind: 'unavailable', partial: false, docRef: 'https://platform.claude.com/docs/en/build-with-claude/usage-cost-api',
    toSnapshot: unavailableAdapter({ adapterId: 'anthropic-usage-cost-api', provider: 'anthropic', agent: 'api',
      reason: 'requires-admin-credential-not-authorized', source: 'anthropic-admin-api',
      docRef: 'https://platform.claude.com/docs/en/build-with-claude/usage-cost-api' }) }),
  'openai-organization-usage-api': Object.freeze({ id: 'openai-organization-usage-api', provider: 'openai', agent: 'api',
    kind: 'unavailable', partial: false, docRef: 'https://platform.openai.com/docs/api-reference/usage',
    toSnapshot: unavailableAdapter({ adapterId: 'openai-organization-usage-api', provider: 'openai', agent: 'api',
      reason: 'requires-admin-credential-not-authorized', source: 'openai-administration-api',
      docRef: 'https://platform.openai.com/docs/api-reference/usage' }) }),
  'openai-codex': Object.freeze({ id: 'openai-codex', provider: 'openai', agent: 'codex',
    kind: 'unavailable', partial: false, docRef: null,
    toSnapshot: unavailableAdapter({ adapterId: 'openai-codex', provider: 'openai', agent: 'codex',
      reason: 'no-supported-source-verified', source: 'none' }) }),
});

export function adapt(adapterId, input, opts) {
  if (!Object.hasOwn(ADAPTERS, adapterId)) fail('adapter', `debe ser uno de: ${Object.keys(ADAPTERS).join(', ')}`);
  return ADAPTERS[adapterId].toSnapshot(input, opts);
}

// Vista efectiva en `now`: una instantánea vencida pasa cada métrica known a stale; una ventana
// incluida cuyo reinicio ya ocurrió deja de describir el uso actual y se descarta.
export function assessSnapshot(snapshot, now) {
  validateSnapshot(snapshot);
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('now debe ser un entero en milisegundos');
  if (snapshot.observedAt > now) throw new TypeError('snapshot.observedAt es posterior a now');
  const ageMs = now - snapshot.observedAt;
  const expired = ageMs > snapshot.maxAgeMs;
  const stale = { state: 'stale', reason: 'max-age-exceeded' };
  const metrics = structuredClone(snapshot.metrics);
  for (const group of Object.values(metrics))
    for (const [name, metric] of Object.entries(group))
      if (expired && metric.state === 'known') group[name] = stale;
  for (const name of ['included', 'perModel']) {
    const metric = metrics.capacity[name];
    if (metric.state !== 'known') continue;
    const current = metric.value.filter(w => w.resetsAt === null || w.resetsAt > now);
    metrics.capacity[name] = current.length ? { ...metric, value: current } : { state: 'stale', reason: 'window-reset' };
  }
  return { snapshotId: digest(snapshot), provider: snapshot.provider, agent: snapshot.agent,
    adapter: snapshot.provenance.adapter, method: snapshot.provenance.method, ageMs, fresh: !expired, metrics };
}

export function stateSummary(assessed) {
  const out = {};
  for (const [group, metrics] of Object.entries(assessed.metrics))
    for (const [name, metric] of Object.entries(metrics)) out[`${group}.${name}`] = metric.state;
  return out;
}
