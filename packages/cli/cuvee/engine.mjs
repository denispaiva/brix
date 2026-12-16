// Recomendador determinista. Las compuertas obligatorias (seguridad, privacidad, permisos, costo
// y capacidad) corren antes de cualquier puntaje; solo los candidatos elegibles se puntúan con
// los pesos de la política. El motor no tiene efectos: no despacha, no cambia modelos ni
// contacta proveedores.
import { VERSIONS, FACTORS, CLASSES, classRank, digest, validateCatalog, validatePolicy,
  validateRequest, plain, fail } from './contract.mjs';
import { assessSnapshot, stateSummary } from './telemetry.mjs';

// El modo auto queda desactivado en v1, diga lo que diga la entrada. Habilitarlo exige una
// versión nueva con contrato de certificación y una decisión explícita del Owner.
export const AUTO_ENABLED = false;
export const GATES = Object.freeze(['security', 'privacy', 'permissions', 'cost', 'capacity']);

const round = n => Math.round(n * 10_000) / 10_000;
const LATENCY_SCORE = { fast: 1, medium: 0.6, slow: 0.3 };
// La falta de datos de capacidad, presión/renovación o disponibilidad/latencia puntúa de forma
// pesimista: lo desconocido nunca supera a un valor conocido por el solo hecho de serlo (VCX-P8).
// La calidad sin historial usa el prior neutro. El costo no es un factor: es una compuerta, y el
// costo relativo solo desempata.
export const UNKNOWN_SCORE = 0.25;

function requiredClass(request, policy) {
  const reasons = [];
  let cls = policy.categories[request.category].class;
  reasons.push(`category:${request.category}=${cls}`);
  const raise = (candidate, why) => {
    if (classRank(candidate) > classRank(cls)) { cls = candidate; reasons.push(why); }
  };
  raise(policy.floors.risk[request.risk], `risk-floor:${request.risk}=${policy.floors.risk[request.risk]}`);
  if (request.sensitive) raise(policy.floors.sensitive, `sensitive-floor=${policy.floors.sensitive}`);
  for (const s of [...request.signals].sort()) raise(policy.floors.signals[s], `signal:${s}=${policy.floors.signals[s]}`);
  if (request.elevation) raise(request.elevation.toClass, `elevation:${request.elevation.reason}=${request.elevation.toClass}`);
  return { cls, reasons };
}

function targetEffort(request, policy) {
  const order = policy.effortOrder;
  let rank = order.indexOf(policy.categories[request.category].effort);
  const floor = policy.floors.minEffort[request.risk];
  if (floor !== undefined) rank = Math.max(rank, order.indexOf(floor));
  if (request.elevation) rank = Math.min(order.length - 1, rank + 1);
  return order[rank];
}

function pickEffort(candidate, target, policy) {
  const order = policy.effortOrder;
  const offered = candidate.efforts.filter(e => order.includes(e)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  if (offered.length === 0) return { effort: null, gap: 'effort-not-selectable' };
  const fit = offered.find(e => order.indexOf(e) >= order.indexOf(target));
  return fit ? { effort: fit, gap: null } : { effort: offered.at(-1), gap: 'effort-below-target' };
}

function telemetryFor(candidate, assessed) {
  const matches = assessed.filter(a => a.provider === candidate.provider && a.agent === candidate.agent);
  if (matches.length === 0) return null;
  // Gana la más fresca; los empates se resuelven por identidad para no depender del orden de entrada.
  return matches.sort((a, b) => a.ageMs - b.ageMs || (a.snapshotId < b.snapshotId ? -1 : 1))[0];
}

// Ventanas que limitan a un candidato: las incluidas de su proveedor y agente, más los límites
// propios de su modelo. Las ventanas se superponen: manda la más restrictiva.
function capacityView(t, policy, candidate) {
  const missing = { state: 'unknown', reason: 'no-snapshot' };
  const included = t?.metrics.capacity.included ?? missing;
  const additional = t?.metrics.capacity.additional ?? missing;
  const perModel = t?.metrics.capacity.perModel ?? missing;
  const windows = [
    ...(included.state === 'known' ? included.value.map(w => ({ ...w, scope: 'included' })) : []),
    ...(perModel.state === 'known'
      ? perModel.value.filter(m => m.model === candidate.model).map(({ model: _m, ...w }) => ({ ...w, scope: 'model' })) : []),
  ];
  const maxUsed = windows.length ? Math.max(...windows.map(w => w.usedPercent)) : null;
  const binding = windows.filter(w => w.usedPercent >= policy.capacity.exhaustedAtPercent);
  return { included, additional, windows, maxUsed, exhausted: binding.length > 0,
    exhaustedScope: binding.some(w => w.scope === 'model') && !binding.some(w => w.scope === 'included') ? 'model' : 'included',
    consumption: t?.metrics.consumption ?? { rate: missing, depletion: missing },
    additionalEnabled: additional.state === 'known' ? additional.value.enabled : null };
}

function gate(candidate, ctx) {
  const { request, policy, required, budget } = ctx;
  if (candidate.selectable === false) return { gate: 'security', reason: 'not-selectable' };
  if (classRank(candidate.class) < classRank(required)) return { gate: 'security', reason: 'class-below-required' };
  // En una categoría independiente, `request.current` identifica al autor del trabajo revisado:
  // el mismo modelo no puede revisarse a sí mismo.
  const cur = request.current;
  if (ctx.independent && cur && cur.provider === candidate.provider && cur.agent === candidate.agent &&
    cur.model === candidate.model) return { gate: 'security', reason: 'same-model-as-author' };
  if (request.sensitive && !candidate.allowsPrivateData) return { gate: 'privacy', reason: 'private-data-not-allowed' };
  const missing = request.requiredPermissions.filter(p => !candidate.permissions.includes(p));
  if (missing.length) return { gate: 'permissions', reason: `missing:${missing.sort().join(',')}` };
  const cap = capacityView(ctx.telemetry(candidate), policy, candidate);
  if (candidate.costBasis === 'pay-per-token' && !policy.allowPayPerToken)
    return { gate: 'cost', reason: 'pay-per-token-not-authorized' };
  if (['pay-per-token', 'credits'].includes(candidate.costBasis)) {
    if (candidate.incrementalUsd === null) return { gate: 'cost', reason: 'incremental-cost-unknown' };
    if (candidate.incrementalUsd > budget) return { gate: 'cost', reason: 'over-budget' };
    return { pass: true, cap, cost: { usd: candidate.incrementalUsd, state: 'declared', basis: candidate.costBasis } };
  }
  if (cap.exhausted) {
    const scope = cap.exhaustedScope;
    if (cap.additionalEnabled === false) return { gate: 'capacity', reason: `${scope === 'model' ? 'model-limit' : 'included-capacity'}-exhausted` };
    return { gate: 'cost', reason: cap.additionalEnabled ? 'would-consume-additional-capacity'
      : `${scope === 'model' ? 'model-limit' : 'included'}-exhausted-additional-unknown` };
  }
  const verified = cap.included.state === 'known' && cap.additionalEnabled === false;
  return { pass: true, cap, cost: verified ? { usd: 0, state: 'known', basis: candidate.costBasis }
    : { usd: 0, state: 'conditional', basis: candidate.costBasis,
      condition: 'no-additional-paid-capacity-consumed' } };
}

// Presión/renovación de una ventana, en orden de preferencia de la evidencia:
// 1. projection: con proyección de agotamiento conocida, la fracción del tiempo hasta el
//    reinicio que se alcanza a cubrir (1 si no se agota antes de renovarse);
// 2. rate: con ritmo histórico conocido, capacidad restante frente al consumo proyectado hasta
//    el reinicio;
// 3. time-share: sin ritmo ni proyección, capacidad restante frente a la fracción de tiempo que
//    falta, suponiendo consumo uniforme (se declara como faltante).
// Sin reinicio conocido la ventana no aporta dato.
function windowPressure(w, now, consumption) {
  if (w.resetsAt === null) return null;
  const left = Math.max(1, w.resetsAt - now);
  const depletion = consumption.depletion.state === 'known'
    ? consumption.depletion.value.find(d => d.window === w.window) : undefined;
  if (depletion) {
    const covered = depletion.exhaustsAt === null || depletion.exhaustsAt >= w.resetsAt ? 1
      : Math.max(0, depletion.exhaustsAt - now) / left;
    return { pressure: covered, method: 'projection' };
  }
  const rate = consumption.rate.state === 'known' ? consumption.rate.value.find(r => r.window === w.window) : undefined;
  if (rate) {
    const projected = rate.percentPerHour * (left / 3_600_000);
    return { pressure: projected <= 0 ? 1 : Math.min(1, (100 - w.usedPercent) / projected), method: 'rate' };
  }
  if (!Number.isSafeInteger(w.durationMs)) return null;
  const remainingTime = Math.min(1, Math.max(1e-6, left / w.durationMs));
  return { pressure: Math.min(1, (1 - w.usedPercent / 100) / remainingTime), method: 'time-share' };
}

function score(candidate, ctx, cap) {
  const { request, policy, required, now } = ctx;
  const gaps = [];
  const f = {};
  const unknownCapacity = `included-capacity-${cap.included.state}:${cap.included.reason ?? 'n/a'}`;
  f.capacity = cap.maxUsed === null ? { score: UNKNOWN_SCORE, known: false, basis: unknownCapacity }
    : { score: 1 - cap.maxUsed / 100, known: true, basis: `max-used=${cap.maxUsed}%` };
  // El ritmo y la proyección se declaran por ventana incluida; un límite propio del modelo
  // solo admite la heurística de tiempo.
  const none = { rate: { state: 'unknown' }, depletion: { state: 'unknown' } };
  const pressures = cap.windows
    .map(w => [w.scope === 'model' ? `model:${w.window}` : w.window,
      windowPressure(w, now, w.scope === 'model' ? none : cap.consumption)])
    .filter(([, p]) => p !== null);
  f.pressure = pressures.length === 0
    ? { score: UNKNOWN_SCORE, known: false, basis: cap.maxUsed === null ? unknownCapacity : 'renewal-unknown' }
    : { score: Math.min(...pressures.map(([, p]) => p.pressure)), known: true,
      basis: pressures.map(([name, p]) => `${name}=${round(p.pressure)}(${p.method})`).join(',') };
  if (pressures.some(([, p]) => p.method === 'time-share')) gaps.push('pressure-without-consumption-rate');
  f.fit = { score: Math.max(0, 1 - 0.5 * (classRank(candidate.class) - classRank(required))), known: true,
    basis: `${candidate.class} for required ${required}` };
  const q = ctx.quality?.[request.category]?.[candidate.id];
  f.quality = !q || q.total === 0 ? { score: 0.5, known: false, basis: 'no-outcome-history' }
    : { score: (q.accepted + 1) / (q.total + 2), known: true, basis: `accepted=${q.accepted}/${q.total}` };
  const cur = request.current ?? null;
  const same = cur && cur.provider === candidate.provider && cur.agent === candidate.agent;
  f.continuity = ctx.independent ? { score: 0, known: true, basis: 'independence-required' }
    : { score: same && cur.model === candidate.model ? 1 : same ? 0.5 : 0, known: true,
      basis: cur ? (same ? (cur.model === candidate.model ? 'same-model' : 'same-agent') : 'handoff') : 'no-current' };
  // Disponibilidad/latencia: un candidato con selección sin confirmar (null) o latencia
  // desconocida no aporta dato; uno no seleccionable ya fue descartado por la compuerta.
  f.availability = candidate.selectable !== true
    ? { score: UNKNOWN_SCORE, known: false, basis: 'selectable-unconfirmed' }
    : candidate.latency === null ? { score: UNKNOWN_SCORE, known: false, basis: 'latency-unknown' }
    : { score: LATENCY_SCORE[candidate.latency], known: true, basis: `selectable,${candidate.latency}` };
  let total = 0;
  for (const k of FACTORS) {
    const w = policy.weights[k];
    f[k] = { ...f[k], score: round(f[k].score), weight: w, contribution: round(w * f[k].score) };
    total += w * f[k].score;
    if (!f[k].known && w > 0) gaps.push(`${k}:${f[k].basis}`);
  }
  const coverage = FACTORS.reduce((acc, k) => acc + (f[k].known ? policy.weights[k] : 0), 0) / 100;
  return { total: round(total), factors: f, gaps, coverage };
}

function describe(c, effort) {
  return { candidateId: c.id, provider: c.provider, agent: c.agent, model: c.model, class: c.class, effort };
}

function validQuality(quality) {
  if (quality === undefined || quality === null) return;
  if (!plain(quality)) fail('quality', 'debe ser un objeto');
  for (const [cat, byCandidate] of Object.entries(quality)) {
    if (!plain(byCandidate)) fail(`quality.${cat}`, 'debe ser un objeto');
    for (const [k, v] of Object.entries(byCandidate))
      if (!plain(v) || !Number.isSafeInteger(v.accepted) || !Number.isSafeInteger(v.total) ||
          v.accepted < 0 || v.total < v.accepted) fail(`quality.${cat}.${k}`, 'debe ser {accepted, total} con 0 <= accepted <= total');
  }
}

export function recommend({ request, policy, catalog, snapshots = [], now, quality = null }) {
  validatePolicy(policy);
  validateCatalog(catalog);
  validateRequest(request, policy);
  validQuality(quality);
  if (!Array.isArray(snapshots)) fail('snapshots', 'debe ser una lista');
  const assessed = snapshots.map(s => assessSnapshot(s, now));
  const { cls: required, reasons: classReasons } = requiredClass(request, policy);
  const budget = Math.min(policy.maxIncrementalUsd, request.budget?.maxIncrementalUsd ?? Infinity);
  const independent = policy.categories[request.category].independent === true;
  const ctx = { request, policy, required, budget, quality, now, independent,
    telemetry: c => telemetryFor(c, assessed) };
  const effortTarget = targetEffort(request, policy);

  const rejected = [];
  const ranked = [];
  for (const c of catalog.candidates) {
    const g = gate(c, ctx);
    if (!g.pass) { rejected.push({ candidateId: c.id, gate: g.gate, reason: g.reason }); continue; }
    const s = score(c, ctx, g.cap);
    const e = pickEffort(c, effortTarget, policy);
    ranked.push({ c, s, e, cost: g.cost, cap: g.cap });
  }
  ranked.sort((a, b) => b.s.total - a.s.total || classRank(a.c.class) - classRank(b.c.class) ||
    (a.c.relativeCost ?? Infinity) - (b.c.relativeCost ?? Infinity) ||
    catalog.candidates.indexOf(a.c) - catalog.candidates.indexOf(b.c));

  const requested = request.mode;
  const blockedBy = requested === 'auto' ? ['auto-hard-disabled-v1', 'certification-missing', 'owner-approval-missing'] : [];
  const effective = requested === 'auto' && !AUTO_ENABLED ? 'recommend' : requested;
  const top = ranked[0] ?? null;
  const status = !top ? 'no-eligible-candidate' : effective === 'observe' ? 'observed' : 'recommended';

  const choice = top && { ...describe(top.c, top.e.effort), score: top.s.total, factors: top.s.factors };
  const alternatives = ranked.slice(1).map(r => ({ ...describe(r.c, r.e.effort), score: r.s.total }));
  const gaps = top ? [...top.s.gaps, ...(top.e.gap ? [top.e.gap] : [])] : ['no-eligible-candidate'];
  let confidenceScore = top ? top.s.coverage : 0;
  if (top?.cost.state === 'conditional') { confidenceScore -= 0.1; gaps.push('incremental-cost-conditional'); }
  if (top && ranked[1] && top.s.total - ranked[1].s.total < 2) { confidenceScore -= 0.1; gaps.push('narrow-margin'); }
  confidenceScore = round(Math.max(0, confidenceScore));
  let level = confidenceScore >= policy.confidence.high ? 'high' : confidenceScore >= policy.confidence.medium ? 'medium' : 'low';
  // Sin telemetría utilizable del proveedor elegido, la confianza no puede superar low.
  const chosenTelemetry = top ? ctx.telemetry(top.c) : null;
  if (top && (!chosenTelemetry || chosenTelemetry.method === 'unavailable')) {
    level = 'low';
    gaps.push(chosenTelemetry ? 'telemetry-unavailable' : 'telemetry-missing');
  }

  const reasons = [];
  let authority = null;
  if (!top) { reasons.push('no-eligible-candidate'); authority = 'owner'; }
  else if (effective !== 'observe') {
    const cur = request.current;
    if (!cur || cur.provider !== top.c.provider || cur.agent !== top.c.agent || cur.model !== top.c.model)
      reasons.push('handoff-requires-existing-delegation');
    if (request.elevation) reasons.push('elevation-declared');
    // Sin autor declarado, la independencia no se puede comprobar: lo verifica el consumidor.
    if (independent && !cur) { reasons.push('independence-unverified'); gaps.push('independence-unverified'); }
    if (top.cost.state !== 'known' || top.cost.usd !== 0) reasons.push('verify-zero-incremental-cost-at-effect');
    if (reasons.length) authority = 'consumer';
  }
  const fallback = !top ? { action: 'escalate-owner', reason: 'no-eligible-candidate' }
    : ranked[1] ? { action: 'use-alternative', ...describe(ranked[1].c, ranked[1].e.effort) }
    : { action: 'escalate-owner', reason: 'no-eligible-alternative' };

  const used = new Set();
  const evidenceSnapshots = assessed.map(a => ({ snapshotId: a.snapshotId, provider: a.provider, agent: a.agent,
    adapter: a.adapter, method: a.method, fresh: a.fresh, states: stateSummary(a) }))
    .sort((a, b) => (a.snapshotId < b.snapshotId ? -1 : 1));
  const missingTelemetry = [];
  for (const c of catalog.candidates) {
    const key = `${c.provider}/${c.agent}`;
    if (!used.has(key) && !ctx.telemetry(c)) missingTelemetry.push(key);
    used.add(key);
  }
  // `evaluatedAt` participa de la identidad: la presión/renovación depende del tiempo que falta
  // para cada reinicio. Un reintento idempotente reutiliza el mismo `now`.
  const evidence = { evaluatedAt: now, policyDigest: digest(policy), catalogDigest: digest(catalog),
    qualityDigest: quality ? digest(quality) : null, snapshots: evidenceSnapshots, missingTelemetry };

  const explanation = [
    `Clase requerida ${required}: ${classReasons.join('; ')}.`,
    `Compuertas previas al scoring: ${rejected.length} candidato(s) descartado(s), ${ranked.length} elegible(s).`,
  ];
  if (top) explanation.push(`Mayor puntaje ${top.s.total}/100 para ${top.c.id} con pesos ` +
    FACTORS.map(k => `${k}=${policy.weights[k]}`).join(', ') + '.');
  if (requested === 'auto') explanation.push('Modo auto desactivado en v1: se entrega como recomendación sin ejecución.');
  if (effective === 'observe') explanation.push('Modo observe: se registra la evaluación sin recomendación accionable.');

  const body = {
    version: VERSIONS.recommendation, taskId: request.taskId, category: request.category, risk: request.risk,
    mode: { requested, effective, autoExecution: false, blockedBy },
    status, requiredClass: required, classReasons, effortTarget,
    recommendation: status === 'recommended' ? choice : null,
    shadow: status === 'observed' ? choice : null,
    alternatives, rejected,
    confidence: { level, score: confidenceScore, gaps },
    evidence,
    incrementalCost: top ? top.cost : null,
    impact: top ? { class: top.c.class, relativeCost: top.c.relativeCost,
      consumes: top.c.costBasis === 'subscription-included' ? 'included-capacity' : top.c.costBasis,
      includedCapacity: { state: top.cap.included.state, maxUsedPercent: top.cap.maxUsed } } : null,
    fallback,
    authorization: { autoExecute: false, required: reasons.length > 0, authority, reasons },
    explanation,
  };
  const decisionId = digest([VERSIONS.recommendation, request, evidence]);
  return { decisionId, ...body };
}

export { CLASSES };
