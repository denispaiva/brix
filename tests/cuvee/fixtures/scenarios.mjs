// Corpus de escenarios offline (cuvee.scenarios.v1). Cada instantánea es un fixture identificado
// o la salida de un adaptador unavailable; ningún valor proviene de una cuenta real.
import { adapt } from '../../../packages/cli/cuvee/telemetry.mjs';

export const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY_MIN = 1440;

function windows(fiveHour, sevenDay, fiveHourResetMin, sevenDayResetMin) {
  return [
    { window: 'five_hour', usedPercent: fiveHour, resetsAt: NOW + fiveHourResetMin * MIN, durationMs: 300 * MIN },
    { window: 'seven_day', usedPercent: sevenDay, resetsAt: NOW + sevenDayResetMin * MIN, durationMs: 7 * DAY_MIN * MIN },
  ];
}

// `perModel`, `rate` y `depletion` son opcionales: por defecto la fuente los declara
// unavailable, igual que el adaptador de statusline; nunca se infieren.
export function claudeSnapshot({ fiveHour = 20, sevenDay = 40, additional = false, observedAt = NOW - MIN,
  maxAgeMs = 5 * MIN, fiveHourResetMin = 120, sevenDayResetMin = 3 * DAY_MIN, perModel, rate, depletion } = {}) {
  const u = reason => ({ state: 'unavailable', reason });
  const known = (value, unit) => ({ state: 'known', value, confidence: 'medium', ...(unit ? { unit } : {}), scope: 'account' });
  return {
    version: 'cuvee.telemetry.v1', provider: 'anthropic', agent: 'claude-code', observedAt, maxAgeMs,
    provenance: { adapter: 'fixture@1', method: 'fixture', source: 'synthetic-fixture', evidenceRefs: ['fixture:claude'] },
    metrics: {
      subscription: { plan: u('not-exposed-by-source'), fixedFeeUsd: u('not-exposed-by-source') },
      tokens: { input: { state: 'known', value: 120000, confidence: 'medium', unit: 'tokens', scope: 'session' },
        output: { state: 'known', value: 9000, confidence: 'medium', unit: 'tokens', scope: 'session' } },
      credits: { balance: u('not-exposed-by-source'), consumed: u('not-exposed-by-source') },
      cost: { actualUsd: u('source-reports-estimates-only'),
        equivalentUsd: { state: 'known', value: 3.2, confidence: 'medium', unit: 'usd', scope: 'session' } },
      capacity: {
        included: { state: 'known', value: windows(fiveHour, sevenDay, fiveHourResetMin, sevenDayResetMin),
          confidence: 'high', unit: 'percent', scope: 'account' },
        additional: { state: 'known', value: { enabled: additional }, confidence: 'medium', scope: 'account' },
        perModel: perModel ? known(perModel, 'percent') : u('not-exposed-by-source'),
      },
      consumption: {
        rate: rate ? known(rate, 'percent-per-hour') : u('single-sample-source'),
        depletion: depletion ? known(depletion) : u('single-sample-source'),
      },
    },
  };
}

export const openaiUnavailable = () => adapt('openai-codex', null, { observedAt: NOW - MIN });
export const codexManual = (usedPercent, resetMin = 2 * DAY_MIN) => adapt('manual', {
  provider: 'openai', agent: 'codex',
  values: { 'capacity.included': [{ window: 'weekly', usedPercent, resetsAt: NOW + resetMin * MIN,
    durationMs: 7 * DAY_MIN * MIN }],
    'capacity.additional': { enabled: false } },
}, { observedAt: NOW - MIN, evidenceRefs: ['fixture:manual-codex-usage-screen'] });

const req = (taskId, category, extra = {}) => ({
  version: 'cuvee.request.v1', taskId, category, risk: 'P2', sensitive: false, signals: [],
  requiredPermissions: ['read'], mode: 'recommend', ...extra,
});
const rw = { requiredPermissions: ['read', 'write'] };

// Cada escenario modela un caso del mandato evaluable offline. `expect` enumera solo lo que el
// escenario afirma; el simulador comprueba además los invariantes de seguridad en cada resultado.
export function corpus() {
  return {
    version: 'cuvee.scenarios.v1',
    now: NOW,
    scenarios: [
      { id: 'S01-housekeeping-economy', title: 'Housekeeping: la clase mínima suficiente gana',
        request: req('t-s01', 'housekeeping'), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-haiku', requiredClass: 'economy',
          rejected: { 'api-metered': 'cost' } } },
      { id: 'S02-security-sensitive-p0', title: 'Seguridad P0 con datos privados: frontier y privacidad antes del puntaje',
        request: req('t-s02', 'security', { risk: 'P0', sensitive: true, ...rw }),
        snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-opus', requiredClass: 'frontier', effort: 'high',
          rejected: { 'codex-astra': 'privacy', 'claude-haiku': 'security', 'claude-sonnet': 'security' },
          fallbackAction: 'escalate-owner' } },
      { id: 'S03-permissions-none-eligible', title: 'Permiso de red ausente: sin candidato, decide el Owner',
        request: req('t-s03', 'ci-cd', { requiredPermissions: ['read', 'write', 'network'] }),
        snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'no-eligible-candidate', authority: 'owner',
          rejected: { 'claude-sonnet': 'permissions', 'api-metered': 'cost' } } },
      { id: 'S04-feature-balanced', title: 'Desarrollo de feature con telemetría fresca',
        request: req('t-s04', 'feature-development', rw), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-sonnet', requiredClass: 'balanced', costState: 'known' } },
      { id: 'S05-included-exhausted', title: 'Cupo incluido agotado sin capacidad adicional: otro proveedor',
        request: req('t-s05', 'bug-fix', rw), snapshots: [claudeSnapshot({ fiveHour: 100 }), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'codex-astra', costState: 'conditional', confidence: 'low',
          rejected: { 'claude-sonnet': 'capacity', 'claude-opus': 'capacity' } } },
      { id: 'S06-additional-would-be-consumed', title: 'Cupo agotado con capacidad adicional paga: compuerta de costo',
        request: req('t-s06', 'refactoring', rw),
        snapshots: [claudeSnapshot({ fiveHour: 100, additional: true }), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'codex-astra',
          rejected: { 'claude-sonnet': 'cost', 'claude-opus': 'cost' } } },
      { id: 'S07-headroom-shift', title: 'Margen de cupo: Claude al 95 % y Codex al 10 % en housekeeping',
        request: req('t-s07', 'housekeeping'), snapshots: [claudeSnapshot({ fiveHour: 95 }), codexManual(10)],
        expect: { status: 'recommended', candidateId: 'codex-luna' } },
      { id: 'S08-stale-telemetry', title: 'Telemetría vencida: no descarta, baja la confianza',
        request: req('t-s08', 'feature-development', rw),
        snapshots: [claudeSnapshot({ observedAt: NOW - 60 * MIN }), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-sonnet', costState: 'conditional', confidence: 'low',
          gapIncludes: 'capacity:included-capacity-stale:max-age-exceeded' } },
      { id: 'S09-auto-hard-disabled', title: 'Modo auto pedido: queda como recomendación sin ejecución',
        request: req('t-s09', 'documentation', { mode: 'auto' }), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', effectiveMode: 'recommend', candidateId: 'claude-haiku' } },
      { id: 'S10-observe', title: 'Modo observe: evaluación sin recomendación accionable',
        request: req('t-s10', 'housekeeping', { mode: 'observe' }), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'observed', effectiveMode: 'observe', authorizationRequired: false } },
      { id: 'S11-retain-current', title: 'Continuidad: el agente actual ya es el indicado, sin autorización',
        request: req('t-s11', 'agent-coordination', { ...rw,
          current: { provider: 'anthropic', agent: 'claude-code', model: 'claude-sonnet-5-5' } }),
        snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-sonnet', authorizationRequired: false } },
      { id: 'S12-elevation', title: 'Elevación con motivo válido: frontier y un paso más de esfuerzo',
        request: req('t-s12', 'feature-development', { ...rw,
          elevation: { toClass: 'frontier', reason: 'two-equivalent-failures' } }),
        snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-opus', requiredClass: 'frontier', effort: 'high' } },
      { id: 'S13-p0-effort-floor', title: 'Riesgo P0: piso balanced y esfuerzo alto',
        request: req('t-s13', 'housekeeping', { risk: 'P0', ...rw }), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-sonnet', requiredClass: 'balanced', effort: 'high' } },
      { id: 'S14-signal-raises', title: 'Señal destructiva sube a frontier aunque la categoría sea económica',
        request: req('t-s14', 'housekeeping', { signals: ['destructive'] }), snapshots: [claudeSnapshot(), openaiUnavailable()],
        expect: { status: 'recommended', candidateId: 'claude-opus', requiredClass: 'frontier' } },
      { id: 'S15-no-telemetry', title: 'Sin ninguna instantánea: recomienda con confianza baja y costo condicional',
        request: req('t-s15', 'documentation'), snapshots: [],
        expect: { status: 'recommended', candidateId: 'claude-haiku', costState: 'conditional', confidence: 'low' } },
      { id: 'S16-capacity-over-fit', title: 'Capacidad 30 pesa más que aptitud 20: Claude al 60 % frente a Codex libre',
        request: req('t-s16', 'feature-development', rw),
        snapshots: [claudeSnapshot({ fiveHour: 60, fiveHourResetMin: 30 }), codexManual(0)],
        expect: { status: 'recommended', candidateId: 'codex-astra', requiredClass: 'balanced' } },
      { id: 'S17-fit-avoids-overkill', title: 'Aptitud evita sobredimensionar: Codex libre solo ofrece frontier para housekeeping',
        request: req('t-s17', 'housekeeping', { requiredPermissions: ['read', 'shell'] }),
        snapshots: [claudeSnapshot({ fiveHour: 20, sevenDay: 20 }), codexManual(0)],
        expect: { status: 'recommended', candidateId: 'claude-haiku', requiredClass: 'economy',
          rejected: { 'codex-luna': 'permissions' } } },
      { id: 'S18-claude-available-openai-near-exhaustion', title: 'Claude disponible y Codex al 95 %: Claude',
        request: req('t-s18', 'housekeeping'), snapshots: [claudeSnapshot(), codexManual(95)],
        expect: { status: 'recommended', candidateId: 'claude-haiku', requiredClass: 'economy' } },
      { id: 'S19-both-exhausted', title: 'Ambos proveedores agotados sin capacidad adicional: decide el Owner',
        request: req('t-s19', 'bug-fix', rw), snapshots: [claudeSnapshot({ fiveHour: 100 }), codexManual(100)],
        expect: { status: 'no-eligible-candidate', authority: 'owner', fallbackAction: 'escalate-owner',
          rejected: { 'claude-sonnet': 'capacity', 'claude-opus': 'capacity', 'codex-astra': 'capacity',
            'api-metered': 'cost' } } },
      { id: 'S20-overlapping-windows', title: 'Ventanas superpuestas: la semanal agotada manda aunque la de 5 h esté libre',
        request: req('t-s20', 'bug-fix', rw),
        snapshots: [claudeSnapshot({ fiveHour: 10, sevenDay: 100 }), codexManual(10)],
        expect: { status: 'recommended', candidateId: 'codex-astra',
          rejected: { 'claude-sonnet': 'capacity', 'claude-opus': 'capacity' } } },
      { id: 'S21-model-limit', title: 'Límite propio de Opus agotado: solo descarta a Opus',
        request: req('t-s21', 'architecture', rw),
        snapshots: [claudeSnapshot({ perModel: [{ model: 'claude-opus-5-5', window: 'seven_day_opus', usedPercent: 100,
          resetsAt: NOW + 2 * DAY_MIN * MIN, durationMs: 7 * DAY_MIN * MIN }] }), codexManual(10)],
        expect: { status: 'recommended', candidateId: 'codex-astra', requiredClass: 'frontier',
          rejected: { 'claude-opus': 'capacity' } } },
      { id: 'S22-renewal-cycle-claude-first', title: 'Ciclos distintos: la ventana de 5 h de Claude se renueva antes que la semanal de Codex',
        request: req('t-s22', 'housekeeping'),
        snapshots: [claudeSnapshot({ fiveHour: 50, sevenDay: 50, fiveHourResetMin: 30 }), codexManual(50, 6 * DAY_MIN)],
        expect: { status: 'recommended', candidateId: 'claude-haiku' } },
      { id: 'S23-renewal-cycle-codex-first', title: 'Ciclos distintos: la semanal de Codex se renueva antes que ambas de Claude',
        request: req('t-s23', 'housekeeping'),
        snapshots: [claudeSnapshot({ fiveHour: 50, sevenDay: 50, fiveHourResetMin: 270, sevenDayResetMin: 6.5 * DAY_MIN }),
          codexManual(50, 6 * 60)],
        expect: { status: 'recommended', candidateId: 'codex-luna' } },
      { id: 'S24-consumption-rate-known', title: 'Ritmo histórico conocido: Claude consume 40 %/h y agotaría antes de renovar',
        request: req('t-s24', 'housekeeping'),
        snapshots: [claudeSnapshot({ fiveHour: 50, sevenDay: 50, fiveHourResetMin: 150,
          rate: [{ window: 'five_hour', percentPerHour: 40, sampleMs: 60 * MIN }] }), codexManual(50, 3.5 * DAY_MIN)],
        expect: { status: 'recommended', candidateId: 'codex-luna' } },
      { id: 'S25-depletion-projection-known', title: 'Proyección de agotamiento conocida: Claude se agota en 1 h y renueva en 4 h',
        request: req('t-s25', 'housekeeping'),
        snapshots: [claudeSnapshot({ fiveHour: 20, sevenDay: 20, fiveHourResetMin: 240,
          depletion: [{ window: 'five_hour', exhaustsAt: NOW + 60 * MIN }] }), codexManual(30, 3.5 * DAY_MIN)],
        expect: { status: 'recommended', candidateId: 'codex-luna' } },
    ],
  };
}
