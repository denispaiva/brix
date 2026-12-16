// Adaptador de línea de comandos de Cuvée. Delgado: lee solo los archivos que se le pasan,
// delega en el núcleo y escribe el resultado en stdout. No persiste estado, no lee
// credenciales ni descubre rutas.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { recommend } from './engine.mjs';
import { adapt, ADAPTERS } from './telemetry.mjs';
import { simulate } from './simulate.mjs';
import { exportRecords } from './records.mjs';

const DEFAULT_POLICY = new URL('./default-policy.json', import.meta.url);

const USAGE = `Uso:
  brix cuvee recommend --request <archivo> --catalog <archivo> [--snapshot <archivo>]... [--policy <archivo>]
      [--quality <archivo>] [--now <ms>] [--format json|markdown]
  brix cuvee snapshot --adapter <${Object.keys(ADAPTERS).join('|')}> --observed-at <ms>
      [--input <archivo>] [--max-age <ms>] [--evidence-ref <ref>]...
  brix cuvee simulate --scenarios <archivo> --catalog <archivo> [--policy <archivo>]
  brix cuvee export --ledger <archivo> --generated-at <ms>`;

const OPTIONS = {
  recommend: { request: {}, catalog: {}, snapshot: { multiple: true }, policy: {}, quality: {}, now: {}, format: {} },
  snapshot: { adapter: {}, input: {}, 'observed-at': {}, 'max-age': {}, 'evidence-ref': { multiple: true } },
  simulate: { scenarios: {}, catalog: {}, policy: {} },
  export: { ledger: {}, 'generated-at': {} },
};

class UsageError extends Error {}

function parse(sub, argv) {
  const options = Object.fromEntries(Object.entries(OPTIONS[sub]).map(([k, v]) => [k, { type: 'string', ...v }]));
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    const name = /'(-{1,2}[^']+)'/.exec(error.message)?.[1] ?? '';
    throw new UsageError(`opción desconocida o mal formada ${name}`.trim());
  }
}

function required(values, name) {
  if (values[name] === undefined || values[name] === '') throw new UsageError(`falta --${name}`);
  return values[name];
}

function millis(value, name) {
  if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)))
    throw new UsageError(`--${name} debe ser un entero en milisegundos`);
  return Number(value);
}

async function json(file, cwd) {
  let text;
  try {
    text = await readFile(file instanceof URL ? file : path.resolve(cwd, file), 'utf8');
  } catch {
    throw new UsageError(`no se pudo leer ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${file} no es JSON válido`);
  }
}

// Precedencia de la política: --policy > cuvee.policyPath de brix.config.json > embebida.
function policySource(values, config) {
  return values.policy ?? config?.cuvee?.policyPath ?? DEFAULT_POLICY;
}

export function renderMarkdown(r) {
  const lines = ['# Cuvée · recomendación', '', `- Decisión: \`${r.decisionId}\``,
    `- Tarea: \`${r.taskId}\` · categoría \`${r.category}\` · riesgo ${r.risk}`,
    `- Modo: ${r.mode.effective}${r.mode.requested === 'auto' ? ' (auto solicitado; desactivado en v1)' : ''}`,
    `- Estado: ${r.status} · clase requerida ${r.requiredClass}`];
  const pick = r.recommendation ?? r.shadow;
  if (pick) lines.push(`- ${r.recommendation ? 'Recomendado' : 'Observado'}: ${pick.candidateId} ` +
    `(${pick.provider} / ${pick.agent} / ${pick.model}, esfuerzo ${pick.effort ?? 'no seleccionable'}, puntaje ${pick.score})`);
  lines.push(`- Confianza: ${r.confidence.level} (${r.confidence.score})${r.confidence.gaps.length ? `; faltantes: ${r.confidence.gaps.join(', ')}` : ''}`);
  if (r.incrementalCost) lines.push(`- Costo incremental: USD ${r.incrementalCost.usd} (${r.incrementalCost.state})`);
  lines.push(`- Fallback: ${r.fallback.action}${r.fallback.candidateId ? ` → ${r.fallback.candidateId}` : ''}`);
  lines.push(`- Autorización: ${r.authorization.required ? `requerida (${r.authorization.authority}): ${r.authorization.reasons.join(', ')}` : 'no requerida'}; ejecución automática: no`);
  if (r.alternatives.length) lines.push('', '## Alternativas', '', ...r.alternatives.map(a => `- ${a.candidateId}: ${a.score}`));
  if (r.rejected.length) lines.push('', '## Descartados antes del puntaje', '', ...r.rejected.map(x => `- ${x.candidateId}: ${x.gate} (${x.reason})`));
  lines.push('', '## Explicación', '', ...r.explanation.map(e => `- ${e}`), '');
  return lines.join('\n');
}

async function execute(sub, argv, { cwd, config }) {
  const values = parse(sub, argv);
  if (sub === 'recommend') {
    const format = values.format ?? 'json';
    if (!['json', 'markdown'].includes(format)) throw new UsageError('--format debe ser json o markdown');
    const request = await json(required(values, 'request'), cwd);
    const catalog = await json(required(values, 'catalog'), cwd);
    const policy = await json(policySource(values, config), cwd);
    const snapshots = await Promise.all((values.snapshot ?? []).map(f => json(f, cwd)));
    const quality = values.quality ? await json(values.quality, cwd) : null;
    // El reloj es explícito para reproducir una decisión; sin --now se usa la hora actual.
    const now = values.now === undefined ? Date.now() : millis(values.now, 'now');
    const result = recommend({ request, policy, catalog, snapshots, now, quality });
    return { code: 0, out: format === 'markdown' ? renderMarkdown(result) : JSON.stringify(result, null, 2) };
  }
  if (sub === 'snapshot') {
    const adapter = required(values, 'adapter');
    const observedAt = millis(required(values, 'observed-at'), 'observed-at');
    const input = values.input ? await json(values.input, cwd) : null;
    const opts = { observedAt, evidenceRefs: values['evidence-ref'] ?? [] };
    if (values['max-age'] !== undefined) opts.maxAgeMs = millis(values['max-age'], 'max-age');
    return { code: 0, out: JSON.stringify(adapt(adapter, input, opts), null, 2) };
  }
  if (sub === 'simulate') {
    const corpus = await json(required(values, 'scenarios'), cwd);
    const catalog = await json(required(values, 'catalog'), cwd);
    const policy = await json(policySource(values, config), cwd);
    const report = simulate({ policy, catalog, corpus });
    return { code: report.verdict === 'validated' ? 0 : 1, out: JSON.stringify(report, null, 2) };
  }
  const ledger = await json(required(values, 'ledger'), cwd);
  const generatedAt = millis(required(values, 'generated-at'), 'generated-at');
  return { code: 0, out: JSON.stringify(exportRecords(ledger, { generatedAt }), null, 2) };
}

export async function runCuveeCli(argv, { cwd = process.cwd(), config = {} } = {}) {
  const [sub, ...rest] = argv;
  if (!Object.hasOwn(OPTIONS, sub ?? '')) {
    console.error(`✖ ${sub ? `subcomando desconocido: ${sub}` : 'falta el subcomando'}\n${USAGE}`);
    return 2;
  }
  try {
    const { code, out } = await execute(sub, rest, { cwd, config });
    process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
    return code;
  } catch (error) {
    if (error instanceof UsageError || error instanceof TypeError) {
      console.error(`✖ ${error.message}\n${USAGE}`);
      return 2;
    }
    throw error;
  }
}
