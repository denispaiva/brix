// API pública de Cuvée v1: optimización de recursos de IA como capacidad técnica de Brix.
// Núcleo ESM puro; la política y la orquestación (Barenboim) quedan en el consumidor.
export { VERSIONS, METRIC_STATES, METRIC_LAYOUT, CLASSES, FACTORS, MODES, COST_BASES,
  validateSnapshot, validateCatalog, validatePolicy, validateRequest, validateOutcome, validateLedger } from './contract.mjs';
export { ADAPTERS, adapt, assessSnapshot } from './telemetry.mjs';
export { recommend, AUTO_ENABLED, GATES, UNKNOWN_SCORE } from './engine.mjs';
export { emptyLedger, recordDecision, reconcileOutcome, qualityFromLedger, exportRecords } from './records.mjs';
export { simulate, perturb } from './simulate.mjs';
