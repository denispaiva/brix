// Registro de decisiones, conciliación de resultados, fallback y export como contratos puros.
// Cada función recibe el registro y devuelve uno nuevo; la persistencia atómica (por ejemplo,
// compare-and-swap) y su almacenamiento son responsabilidad del consumidor, como en
// agent-coordination.v1. Nada de este módulo actúa sobre un orquestador ni sobre un proveedor.
import { VERSIONS, digest, fail, plain, validateLedger, validateOutcome, validatePolicy } from './contract.mjs';

export function emptyLedger() {
  return { version: VERSIONS.ledger, entries: [] };
}

function validDecision(rec) {
  if (!plain(rec) || rec.version !== VERSIONS.recommendation || !/^[a-f0-9]{64}$/.test(rec.decisionId ?? '') ||
      typeof rec.taskId !== 'string' || !plain(rec.evidence) || !plain(rec.fallback) || !plain(rec.authorization))
    fail('decision', `debe ser una recomendación ${VERSIONS.recommendation}`);
}

// Resultados: appended, duplicate (misma identidad y contenido) o conflict (misma identidad,
// otro contenido). Una decisión nueva de la misma tarea reemplaza a la que seguía abierta.
export function recordDecision(ledger, rec) {
  validateLedger(ledger);
  validDecision(rec);
  const next = structuredClone(ledger);
  const fingerprint = digest(rec);
  const existing = next.entries.find(e => e.decisionId === rec.decisionId);
  if (existing) return { ledger, result: existing.fingerprint === fingerprint ? 'duplicate' : 'conflict', supersedes: [] };
  const supersedes = [];
  for (const e of next.entries)
    if (e.taskId === rec.taskId && e.status === 'open') { e.status = 'superseded'; supersedes.push(e.decisionId); }
  next.entries.push({ decisionId: rec.decisionId, fingerprint, taskId: rec.taskId,
    status: rec.status === 'recommended' ? 'open' : 'closed', decision: structuredClone(rec), outcomes: [] });
  validateLedger(next);
  return { ledger: next, result: 'appended', supersedes };
}

function deviations(rec, used) {
  const chosen = rec.recommendation;
  if (!chosen) return ['no-recommendation'];
  const out = ['provider', 'agent', 'model'].filter(k => used[k] !== chosen[k]);
  if (used.effort !== undefined && used.effort !== chosen.effort) out.push('effort');
  return out;
}

// Concilia un resultado observado con su decisión. Devuelve la próxima acción sugerida sin
// ejecutarla: none, reconcile (falta evidencia), fallback o escalate-owner.
export function reconcileOutcome(ledger, outcome, { policy }) {
  validateLedger(ledger);
  validateOutcome(outcome);
  validatePolicy(policy);
  const entry = ledger.entries.find(e => e.decisionId === outcome.decisionId);
  if (!entry) return { ledger, result: 'unknown-decision', reconciliation: null };
  const outcomeId = digest(outcome);
  if (entry.outcomes.some(o => digest(o) === outcomeId)) return { ledger, result: 'duplicate', reconciliation: null };
  if (entry.outcomes.some(o => o.observedAt === outcome.observedAt)) return { ledger, result: 'conflict', reconciliation: null };
  if (entry.status !== 'open') return { ledger, result: 'not-open', reconciliation: null };

  const next = structuredClone(ledger);
  const target = next.entries.find(e => e.decisionId === outcome.decisionId);
  target.outcomes.push(structuredClone(outcome));
  const dev = deviations(target.decision, outcome.used);
  const reconciliation = { decisionId: outcome.decisionId, taskId: target.taskId, result: outcome.result,
    followed: dev.length === 0, deviations: dev, nextAction: 'none', fallback: null, failures: 0 };
  if (outcome.result === 'unknown') {
    reconciliation.nextAction = 'reconcile';
  } else {
    target.status = 'closed';
  }
  if (outcome.result === 'failed') {
    const failures = next.entries.filter(e => e.taskId === target.taskId)
      .reduce((n, e) => n + e.outcomes.filter(o => o.result === 'failed').length, 0);
    reconciliation.failures = failures;
    const fb = target.decision.fallback;
    const usable = fb?.action === 'use-alternative' && fb.model !== outcome.used.model;
    if (failures >= policy.fallback.maxFailures || !usable) {
      reconciliation.nextAction = 'escalate-owner';
      if (failures >= 2 && policy.elevationReasons.includes('two-equivalent-failures'))
        reconciliation.suggestedElevationReason = 'two-equivalent-failures';
    } else {
      reconciliation.nextAction = 'fallback';
      reconciliation.fallback = structuredClone(fb);
    }
  }
  validateLedger(next);
  return { ledger: next, result: 'recorded', reconciliation };
}

// Evidencia de calidad por categoría y candidato, solo de resultados que siguieron la
// recomendación: un desvío no califica al candidato recomendado.
export function qualityFromLedger(ledger) {
  validateLedger(ledger);
  const quality = {};
  for (const e of ledger.entries) {
    const chosen = e.decision.recommendation;
    if (!chosen) continue;
    for (const o of e.outcomes) {
      if (o.result === 'unknown' || deviations(e.decision, o.used).length) continue;
      const slot = ((quality[e.decision.category] ??= {})[chosen.candidateId] ??= { accepted: 0, total: 0 });
      slot.total += 1;
      if (o.result === 'accepted') slot.accepted += 1;
    }
  }
  return quality;
}

const brief = c => c && { candidateId: c.candidateId, provider: c.provider, agent: c.agent, model: c.model,
  class: c.class, effort: c.effort, score: c.score };

// Export neutral para Crianza (aprendizaje) y Mirador (observación). Excluye explicaciones y
// factores detallados; conserva identidades, estados, huellas y resultados.
export function exportRecords(ledger, { generatedAt } = {}) {
  validateLedger(ledger);
  if (!Number.isSafeInteger(generatedAt) || generatedAt < 0) fail('generatedAt', 'debe ser un entero en milisegundos');
  const summary = { decisions: 0, byStatus: {}, outcomes: { accepted: 0, rework: 0, failed: 0, unknown: 0 },
    followed: 0, deviated: 0, telemetryStates: { known: 0, unknown: 0, unavailable: 0, stale: 0 } };
  const records = ledger.entries.map(e => {
    const d = e.decision;
    summary.decisions += 1;
    summary.byStatus[d.status] = (summary.byStatus[d.status] ?? 0) + 1;
    const rejectedByGate = {};
    for (const r of d.rejected) rejectedByGate[r.gate] = (rejectedByGate[r.gate] ?? 0) + 1;
    const telemetry = d.evidence.snapshots.map(s => {
      for (const state of Object.values(s.states)) summary.telemetryStates[state] += 1;
      return { provider: s.provider, agent: s.agent, adapter: s.adapter, method: s.method, fresh: s.fresh, states: s.states };
    });
    const outcomes = e.outcomes.map(o => {
      const dev = deviations(d, o.used);
      summary.outcomes[o.result] += 1;
      summary[dev.length ? 'deviated' : 'followed'] += 1;
      return { result: o.result, followed: dev.length === 0, deviations: dev, used: o.used,
        observedAt: o.observedAt, evidenceRefs: o.evidenceRefs };
    });
    return { decisionId: e.decisionId, taskId: e.taskId, entryStatus: e.status, decisionStatus: d.status,
      category: d.category, risk: d.risk, mode: { requested: d.mode.requested, effective: d.mode.effective },
      requiredClass: d.requiredClass, recommended: brief(d.recommendation), shadow: brief(d.shadow),
      confidence: { level: d.confidence.level, score: d.confidence.score }, incrementalCost: d.incrementalCost,
      rejectedByGate, fallback: d.fallback.action, authorizationRequired: d.authorization.required,
      telemetry, missingTelemetry: d.evidence.missingTelemetry,
      policyDigest: d.evidence.policyDigest, catalogDigest: d.evidence.catalogDigest, outcomes };
  });
  return { version: VERSIONS.export, generatedAt,
    source: { capability: 'cuvee', contracts: [VERSIONS.recommendation, VERSIONS.outcome, VERSIONS.ledger] },
    records, summary };
}
