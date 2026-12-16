// Contratos de Cuvée v1: formas cerradas, estados explícitos y ningún descubrimiento implícito.
// Reutiliza la huella canónica y la regla de identificadores de agent-coordination.v1.
import { digest, id, integer } from '../agent-coordination/protocol.mjs';

export { digest, id };

export const VERSIONS = Object.freeze({
  telemetry: 'cuvee.telemetry.v1',
  catalog: 'cuvee.catalog.v1',
  policy: 'cuvee.policy.v1',
  request: 'cuvee.request.v1',
  recommendation: 'cuvee.recommendation.v1',
  outcome: 'cuvee.outcome.v1',
  ledger: 'cuvee.ledger.v1',
  export: 'cuvee.export.v1',
  scenarios: 'cuvee.scenarios.v1',
});

export const METRIC_STATES = Object.freeze(['known', 'unknown', 'unavailable', 'stale']);
export const CONFIDENCE = Object.freeze(['high', 'medium', 'low']);
export const CLASSES = Object.freeze(['economy', 'balanced', 'frontier']);
export const COST_BASES = Object.freeze(['subscription-included', 'free', 'credits', 'pay-per-token']);
export const MODES = Object.freeze(['observe', 'recommend', 'auto']);
export const RISKS = Object.freeze(['P0', 'P1', 'P2']);
// Factores de la ponderación aprobada por el Owner el 2026-12-15, en su orden: capacidad,
// presión/renovación, aptitud, calidad, continuidad y disponibilidad/latencia.
export const FACTORS = Object.freeze(['capacity', 'pressure', 'fit', 'quality', 'continuity', 'availability']);
export const LATENCIES = Object.freeze(['fast', 'medium', 'slow']);
export const PROVENANCE_METHODS = Object.freeze(['reported', 'manual', 'fixture', 'unavailable']);
export const SCOPES = Object.freeze(['session', 'account', 'organization']);
export const OUTCOME_RESULTS = Object.freeze(['accepted', 'rework', 'failed', 'unknown']);
const DAY = 86_400_000;

// Grupos que toda instantánea declara. Cada uno separa un significado económico distinto:
// cuota fija de suscripción, tokens consumidos, créditos prepagos, costo facturado real,
// equivalente a precio de lista (nunca facturado), capacidad incluida en el plan, capacidad
// adicional paga, límites propios de un modelo, ritmo histórico de consumo y proyección de
// agotamiento. El ritmo y la proyección solo los aporta una fuente que los mida; nunca se
// infieren de una muestra aislada.
export const METRIC_LAYOUT = Object.freeze({
  subscription: ['plan', 'fixedFeeUsd'],
  tokens: ['input', 'output'],
  credits: ['balance', 'consumed'],
  cost: ['actualUsd', 'equivalentUsd'],
  capacity: ['included', 'additional', 'perModel'],
  consumption: ['rate', 'depletion'],
});

export function fail(path, message) {
  throw new TypeError(`${path} ${message}`);
}

export function plain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function only(value, keys, path, optional = []) {
  if (!plain(value)) fail(path, 'debe ser un objeto');
  for (const key of Object.keys(value))
    if (!keys.includes(key) && !optional.includes(key)) fail(`${path}.${key}`, 'no está admitido');
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, 'es obligatorio');
}

function oneOf(value, list, path) {
  if (!list.includes(value)) fail(path, `debe ser uno de: ${list.join(', ')}`);
}

function ident(value, path) {
  if (!id(value)) fail(path, 'debe ser un identificador no vacío');
}

function clockMs(value, path) {
  if (!integer(value, 0, Number.MAX_SAFE_INTEGER)) fail(path, 'debe ser un entero no negativo en milisegundos');
}

function refsList(value, path) {
  if (!Array.isArray(value) || !value.every(id)) fail(path, 'debe ser una lista de identificadores');
}

function finite(value, path, min = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) fail(path, `debe ser un número >= ${min}`);
}

// Métrica: { state, value?, unit?, confidence?, reason?, scope? }. Una métrica known lleva valor
// y confianza; cualquier otro estado lleva motivo y nunca valor.
export function validateMetric(metric, path) {
  only(metric, ['state'], path, ['value', 'unit', 'confidence', 'reason', 'scope']);
  oneOf(metric.state, METRIC_STATES, `${path}.state`);
  if (Object.hasOwn(metric, 'unit')) ident(metric.unit, `${path}.unit`);
  if (Object.hasOwn(metric, 'scope')) oneOf(metric.scope, SCOPES, `${path}.scope`);
  if (metric.state === 'known') {
    if (!Object.hasOwn(metric, 'value') || metric.value === null || metric.value === undefined)
      fail(`${path}.value`, 'es obligatorio cuando state es known');
    oneOf(metric.confidence, CONFIDENCE, `${path}.confidence`);
  } else {
    if (Object.hasOwn(metric, 'value')) fail(`${path}.value`, `debe faltar cuando state es ${metric.state}`);
    ident(metric.reason, `${path}.reason`);
  }
}

function validateWindows(metric, path) {
  if (metric.state !== 'known') return;
  if (!Array.isArray(metric.value) || metric.value.length === 0) fail(`${path}.value`, 'debe ser una lista no vacía de ventanas');
  metric.value.forEach((w, i) => {
    only(w, ['window', 'usedPercent', 'resetsAt'], `${path}.value[${i}]`, ['durationMs']);
    ident(w.window, `${path}.value[${i}].window`);
    finite(w.usedPercent, `${path}.value[${i}].usedPercent`);
    if (w.usedPercent > 100) fail(`${path}.value[${i}].usedPercent`, 'debe ser <= 100');
    if (w.resetsAt !== null) clockMs(w.resetsAt, `${path}.value[${i}].resetsAt`);
    if (Object.hasOwn(w, 'durationMs') && !integer(w.durationMs, 1, 366 * DAY))
      fail(`${path}.value[${i}].durationMs`, 'debe ser un entero positivo en milisegundos');
  });
}

// Límite propio de un modelo (por ejemplo, un medidor semanal exclusivo): solo afecta a los
// candidatos de ese modelo.
function validatePerModel(metric, path) {
  if (metric.state !== 'known') return;
  if (!Array.isArray(metric.value) || metric.value.length === 0) fail(`${path}.value`, 'debe ser una lista no vacía de límites');
  metric.value.forEach((m, i) => {
    only(m, ['model', 'window', 'usedPercent', 'resetsAt'], `${path}.value[${i}]`, ['durationMs']);
    ident(m.model, `${path}.value[${i}].model`);
  });
  validateWindows({ state: 'known', value: metric.value.map(({ model: _m, ...w }) => w) }, path);
}

// Ritmo histórico: puntos porcentuales por hora de una ventana, medidos sobre `sampleMs`.
function validateRate(metric, path) {
  if (metric.state !== 'known') return;
  if (!Array.isArray(metric.value) || metric.value.length === 0) fail(`${path}.value`, 'debe ser una lista no vacía');
  metric.value.forEach((r, i) => {
    only(r, ['window', 'percentPerHour', 'sampleMs'], `${path}.value[${i}]`);
    ident(r.window, `${path}.value[${i}].window`);
    finite(r.percentPerHour, `${path}.value[${i}].percentPerHour`);
    if (!integer(r.sampleMs, 1, 366 * DAY)) fail(`${path}.value[${i}].sampleMs`, 'debe ser un entero positivo en milisegundos');
  });
}

// Proyección de agotamiento: instante estimado en que la ventana llega al 100 %, o null si la
// fuente proyecta que no se agota antes del reinicio.
function validateDepletion(metric, path) {
  if (metric.state !== 'known') return;
  if (!Array.isArray(metric.value) || metric.value.length === 0) fail(`${path}.value`, 'debe ser una lista no vacía');
  metric.value.forEach((d, i) => {
    only(d, ['window', 'exhaustsAt'], `${path}.value[${i}]`);
    ident(d.window, `${path}.value[${i}].window`);
    if (d.exhaustsAt !== null) clockMs(d.exhaustsAt, `${path}.value[${i}].exhaustsAt`);
  });
}

function validateAdditional(metric, path) {
  if (metric.state !== 'known') return;
  only(metric.value, ['enabled'], `${path}.value`, ['usedPercent', 'usedUsd', 'limitUsd', 'period']);
  if (typeof metric.value.enabled !== 'boolean') fail(`${path}.value.enabled`, 'debe ser booleano');
  for (const key of ['usedPercent', 'usedUsd', 'limitUsd'])
    if (Object.hasOwn(metric.value, key)) finite(metric.value[key], `${path}.value.${key}`);
  if (Object.hasOwn(metric.value, 'period')) ident(metric.value.period, `${path}.value.period`);
}

export function validateSnapshot(s, path = 'snapshot') {
  only(s, ['version', 'provider', 'agent', 'observedAt', 'maxAgeMs', 'provenance', 'metrics'], path, ['session']);
  if (s.version !== VERSIONS.telemetry) fail(`${path}.version`, `debe ser ${VERSIONS.telemetry}`);
  ident(s.provider, `${path}.provider`);
  ident(s.agent, `${path}.agent`);
  clockMs(s.observedAt, `${path}.observedAt`);
  if (!integer(s.maxAgeMs, 1, 7 * DAY)) fail(`${path}.maxAgeMs`, 'debe ser un entero entre 1 y 604800000');
  only(s.provenance, ['adapter', 'method', 'source', 'evidenceRefs'], `${path}.provenance`, ['docRef', 'note']);
  ident(s.provenance.adapter, `${path}.provenance.adapter`);
  ident(s.provenance.source, `${path}.provenance.source`);
  oneOf(s.provenance.method, PROVENANCE_METHODS, `${path}.provenance.method`);
  refsList(s.provenance.evidenceRefs, `${path}.provenance.evidenceRefs`);
  for (const key of ['docRef', 'note']) if (Object.hasOwn(s.provenance, key)) ident(s.provenance[key], `${path}.provenance.${key}`);
  only(s.metrics, Object.keys(METRIC_LAYOUT), `${path}.metrics`);
  for (const [group, names] of Object.entries(METRIC_LAYOUT)) {
    only(s.metrics[group], names, `${path}.metrics.${group}`);
    for (const name of names) validateMetric(s.metrics[group][name], `${path}.metrics.${group}.${name}`);
  }
  validateWindows(s.metrics.capacity.included, `${path}.metrics.capacity.included`);
  validateAdditional(s.metrics.capacity.additional, `${path}.metrics.capacity.additional`);
  validatePerModel(s.metrics.capacity.perModel, `${path}.metrics.capacity.perModel`);
  validateRate(s.metrics.consumption.rate, `${path}.metrics.consumption.rate`);
  validateDepletion(s.metrics.consumption.depletion, `${path}.metrics.consumption.depletion`);
  if (s.provenance.method === 'unavailable') {
    for (const group of Object.values(s.metrics))
      for (const metric of Object.values(group))
        if (metric.state === 'known') fail(`${path}.metrics`, 'una fuente unavailable no puede informar métricas known');
  }
  if (Object.hasOwn(s, 'session')) {
    only(s.session, ['model', 'effort'], `${path}.session`);
    validateMetric(s.session.model, `${path}.session.model`);
    validateMetric(s.session.effort, `${path}.session.effort`);
  }
  return s;
}

export function validateCatalog(c, path = 'catalog') {
  only(c, ['version', 'provenance', 'candidates'], path);
  if (c.version !== VERSIONS.catalog) fail(`${path}.version`, `debe ser ${VERSIONS.catalog}`);
  only(c.provenance, ['source', 'declaredBy'], `${path}.provenance`, ['note']);
  ident(c.provenance.source, `${path}.provenance.source`);
  ident(c.provenance.declaredBy, `${path}.provenance.declaredBy`);
  if (!Array.isArray(c.candidates)) fail(`${path}.candidates`, 'debe ser una lista');
  const seen = new Set();
  c.candidates.forEach((k, i) => {
    const p = `${path}.candidates[${i}]`;
    only(k, ['id', 'provider', 'agent', 'model', 'class', 'efforts', 'costBasis', 'incrementalUsd',
      'relativeCost', 'allowsPrivateData', 'permissions', 'latency', 'selectable'], p);
    for (const key of ['id', 'provider', 'agent', 'model']) ident(k[key], `${p}.${key}`);
    if (seen.has(k.id)) fail(`${p}.id`, 'debe ser único');
    seen.add(k.id);
    oneOf(k.class, CLASSES, `${p}.class`);
    refsList(k.efforts, `${p}.efforts`);
    oneOf(k.costBasis, COST_BASES, `${p}.costBasis`);
    if (k.incrementalUsd !== null) finite(k.incrementalUsd, `${p}.incrementalUsd`);
    if (k.relativeCost !== null) finite(k.relativeCost, `${p}.relativeCost`, Number.MIN_VALUE);
    if (typeof k.allowsPrivateData !== 'boolean') fail(`${p}.allowsPrivateData`, 'debe ser booleano');
    refsList(k.permissions, `${p}.permissions`);
    if (k.latency !== null) oneOf(k.latency, LATENCIES, `${p}.latency`);
    if (![true, false, null].includes(k.selectable)) fail(`${p}.selectable`, 'debe ser true, false o null');
  });
  return c;
}

export function validatePolicy(p, path = 'policy') {
  only(p, ['version', 'weights', 'classOrder', 'effortOrder', 'categories', 'floors', 'elevationReasons',
    'capacity', 'confidence', 'maxIncrementalUsd', 'allowPayPerToken', 'fallback'], path, ['$comment', 'provenance']);
  if (p.version !== VERSIONS.policy) fail(`${path}.version`, `debe ser ${VERSIONS.policy}`);
  if (Object.hasOwn(p, 'provenance')) ident(p.provenance, `${path}.provenance`);
  only(p.weights, [...FACTORS], `${path}.weights`);
  let total = 0;
  for (const f of FACTORS) {
    if (!integer(p.weights[f], 0, 100)) fail(`${path}.weights.${f}`, 'debe ser un entero entre 0 y 100');
    total += p.weights[f];
  }
  if (total !== 100) fail(`${path}.weights`, 'debe sumar 100');
  if (JSON.stringify(p.classOrder) !== JSON.stringify(CLASSES)) fail(`${path}.classOrder`, `debe ser ${CLASSES.join(' < ')}`);
  refsList(p.effortOrder, `${path}.effortOrder`);
  if (p.effortOrder.length === 0) fail(`${path}.effortOrder`, 'no puede estar vacío');
  if (!plain(p.categories) || Object.keys(p.categories).length === 0) fail(`${path}.categories`, 'debe ser un objeto no vacío');
  for (const [name, cat] of Object.entries(p.categories)) {
    ident(name, `${path}.categories`);
    only(cat, ['class', 'effort'], `${path}.categories.${name}`, ['independent']);
    if (Object.hasOwn(cat, 'independent') && typeof cat.independent !== 'boolean')
      fail(`${path}.categories.${name}.independent`, 'debe ser booleano');
    oneOf(cat.class, CLASSES, `${path}.categories.${name}.class`);
    oneOf(cat.effort, p.effortOrder, `${path}.categories.${name}.effort`);
  }
  only(p.floors, ['risk', 'sensitive', 'signals', 'minEffort'], `${path}.floors`);
  only(p.floors.risk, [...RISKS], `${path}.floors.risk`);
  for (const r of RISKS) oneOf(p.floors.risk[r], CLASSES, `${path}.floors.risk.${r}`);
  oneOf(p.floors.sensitive, CLASSES, `${path}.floors.sensitive`);
  if (!plain(p.floors.signals)) fail(`${path}.floors.signals`, 'debe ser un objeto');
  for (const [s, cls] of Object.entries(p.floors.signals)) oneOf(cls, CLASSES, `${path}.floors.signals.${s}`);
  if (!plain(p.floors.minEffort)) fail(`${path}.floors.minEffort`, 'debe ser un objeto');
  for (const [r, e] of Object.entries(p.floors.minEffort)) {
    oneOf(r, RISKS, `${path}.floors.minEffort`);
    oneOf(e, p.effortOrder, `${path}.floors.minEffort.${r}`);
  }
  refsList(p.elevationReasons, `${path}.elevationReasons`);
  only(p.capacity, ['exhaustedAtPercent'], `${path}.capacity`);
  finite(p.capacity.exhaustedAtPercent, `${path}.capacity.exhaustedAtPercent`);
  if (p.capacity.exhaustedAtPercent > 100 || p.capacity.exhaustedAtPercent === 0)
    fail(`${path}.capacity.exhaustedAtPercent`, 'debe estar en (0, 100]');
  only(p.confidence, ['high', 'medium'], `${path}.confidence`);
  if (!(p.confidence.high <= 1 && p.confidence.medium >= 0 && p.confidence.medium < p.confidence.high))
    fail(`${path}.confidence`, 'debe cumplir 0 <= medium < high <= 1');
  finite(p.maxIncrementalUsd, `${path}.maxIncrementalUsd`);
  if (typeof p.allowPayPerToken !== 'boolean') fail(`${path}.allowPayPerToken`, 'debe ser booleano');
  only(p.fallback, ['maxFailures'], `${path}.fallback`);
  if (!integer(p.fallback.maxFailures, 1, 10)) fail(`${path}.fallback.maxFailures`, 'debe ser un entero entre 1 y 10');
  return p;
}

export function validateRequest(r, policy, path = 'request') {
  only(r, ['version', 'taskId', 'category', 'risk', 'sensitive', 'signals', 'requiredPermissions', 'mode'], path,
    ['budget', 'current', 'elevation']);
  if (r.version !== VERSIONS.request) fail(`${path}.version`, `debe ser ${VERSIONS.request}`);
  ident(r.taskId, `${path}.taskId`);
  if (!Object.hasOwn(policy.categories, r.category)) fail(`${path}.category`, 'no es una categoría de la política');
  oneOf(r.risk, RISKS, `${path}.risk`);
  if (typeof r.sensitive !== 'boolean') fail(`${path}.sensitive`, 'debe ser booleano');
  refsList(r.signals, `${path}.signals`);
  for (const s of r.signals) if (!Object.hasOwn(policy.floors.signals, s)) fail(`${path}.signals`, `contiene la señal desconocida ${s}`);
  refsList(r.requiredPermissions, `${path}.requiredPermissions`);
  oneOf(r.mode, MODES, `${path}.mode`);
  if (Object.hasOwn(r, 'budget')) {
    only(r.budget, ['maxIncrementalUsd'], `${path}.budget`);
    finite(r.budget.maxIncrementalUsd, `${path}.budget.maxIncrementalUsd`);
  }
  if (Object.hasOwn(r, 'current') && r.current !== null) {
    only(r.current, ['provider', 'agent', 'model'], `${path}.current`, ['effort']);
    for (const key of Object.keys(r.current)) ident(r.current[key], `${path}.current.${key}`);
  }
  if (Object.hasOwn(r, 'elevation') && r.elevation !== null) {
    only(r.elevation, ['toClass', 'reason'], `${path}.elevation`);
    oneOf(r.elevation.toClass, CLASSES, `${path}.elevation.toClass`);
    oneOf(r.elevation.reason, policy.elevationReasons, `${path}.elevation.reason`);
  }
  return r;
}

export function validateOutcome(o, path = 'outcome') {
  only(o, ['version', 'decisionId', 'used', 'result', 'evidenceRefs', 'observedAt'], path);
  if (o.version !== VERSIONS.outcome) fail(`${path}.version`, `debe ser ${VERSIONS.outcome}`);
  ident(o.decisionId, `${path}.decisionId`);
  only(o.used, ['provider', 'agent', 'model'], `${path}.used`, ['effort']);
  for (const key of Object.keys(o.used)) ident(o.used[key], `${path}.used.${key}`);
  oneOf(o.result, OUTCOME_RESULTS, `${path}.result`);
  refsList(o.evidenceRefs, `${path}.evidenceRefs`);
  if (o.evidenceRefs.length === 0) fail(`${path}.evidenceRefs`, 'no puede estar vacío');
  clockMs(o.observedAt, `${path}.observedAt`);
  return o;
}

export function validateLedger(l, path = 'ledger') {
  only(l, ['version', 'entries'], path);
  if (l.version !== VERSIONS.ledger) fail(`${path}.version`, `debe ser ${VERSIONS.ledger}`);
  if (!Array.isArray(l.entries)) fail(`${path}.entries`, 'debe ser una lista');
  const ids = new Set();
  l.entries.forEach((e, i) => {
    const p = `${path}.entries[${i}]`;
    only(e, ['decisionId', 'fingerprint', 'taskId', 'status', 'decision', 'outcomes'], p);
    ident(e.decisionId, `${p}.decisionId`);
    if (ids.has(e.decisionId)) fail(`${p}.decisionId`, 'está duplicado');
    ids.add(e.decisionId);
    ident(e.taskId, `${p}.taskId`);
    oneOf(e.status, ['open', 'closed', 'superseded'], `${p}.status`);
    if (!plain(e.decision) || e.decision.decisionId !== e.decisionId || e.decision.taskId !== e.taskId)
      fail(`${p}.decision`, 'no corresponde a su entrada');
    if (digest(e.decision) !== e.fingerprint) fail(`${p}.fingerprint`, 'no coincide con su decisión');
    if (!Array.isArray(e.outcomes)) fail(`${p}.outcomes`, 'debe ser una lista');
    e.outcomes.forEach((o, j) => validateOutcome(o, `${p}.outcomes[${j}]`));
  });
  return l;
}

export function classRank(cls) {
  return CLASSES.indexOf(cls);
}
