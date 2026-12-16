import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NOW, corpus } from './fixtures/scenarios.mjs';

const run = promisify(execFile);
const BIN = path.join(import.meta.dirname, '..', '..', 'packages', 'cli', 'bin', 'brix.js');
const CATALOG = path.join(import.meta.dirname, 'fixtures', 'catalog.json');

async function brix(args, cwd) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BIN, ...args], { cwd, env: { PATH: process.env.PATH } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cuvee-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (name, value) => {
    const file = path.join(dir, name);
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  return { dir, write };
}

test('recommend: JSON por stdout, sin escribir archivos', async t => {
  const { dir, write } = await workspace(t);
  const s = corpus().scenarios.find(x => x.id === 'S04-feature-balanced');
  const request = await write('request.json', s.request);
  const snaps = await Promise.all(s.snapshots.map((x, i) => write(`snap-${i}.json`, x)));
  const r = await brix(['cuvee', 'recommend', '--request', request, '--catalog', CATALOG,
    ...snaps.flatMap(f => ['--snapshot', f]), '--now', String(NOW)], dir);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.version, 'cuvee.recommendation.v1');
  assert.equal(out.recommendation.candidateId, 'claude-sonnet');
  const again = await brix(['cuvee', 'recommend', '--request', request, '--catalog', CATALOG,
    ...[...snaps].reverse().flatMap(f => ['--snapshot', f]), `--now=${NOW}`], dir);
  assert.equal(JSON.parse(again.stdout).decisionId, out.decisionId);
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['request.json', ...snaps.map(f => path.basename(f))].sort());
});

test('recommend en markdown resume la decisión en español', async t => {
  const { dir, write } = await workspace(t);
  const s = corpus().scenarios.find(x => x.id === 'S09-auto-hard-disabled');
  const request = await write('request.json', s.request);
  const r = await brix(['cuvee', 'recommend', '--request', request, '--catalog', CATALOG,
    '--now', String(NOW), '--format', 'markdown'], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /# Cuvée · recomendación/);
  assert.match(r.stdout, /auto solicitado.*desactivado/i);
  assert.match(r.stdout, /claude-haiku/);
});

test('recommend usa cuvee.policyPath de brix.config.json y el flag tiene precedencia', async t => {
  const { dir, write } = await workspace(t);
  const policy = JSON.parse(await readFile(path.join(import.meta.dirname, '..', '..', 'packages', 'cli', 'cuvee',
    'default-policy.json'), 'utf8'));
  await write('strict.json', { ...policy, categories: { ...policy.categories, housekeeping: { class: 'frontier', effort: 'high' } } });
  await write('brix.config.json', { cuvee: { policyPath: 'strict.json' } });
  const request = await write('request.json', corpus().scenarios[0].request);
  const viaConfig = await brix(['cuvee', 'recommend', '--request', request, '--catalog', CATALOG, '--now', String(NOW)], dir);
  assert.equal(JSON.parse(viaConfig.stdout).requiredClass, 'frontier');
  const defaultPolicy = path.join(import.meta.dirname, '..', '..', 'packages', 'cli', 'cuvee', 'default-policy.json');
  const viaFlag = await brix(['cuvee', 'recommend', '--request', request, '--catalog', CATALOG, '--now', String(NOW),
    '--policy', defaultPolicy], dir);
  assert.equal(JSON.parse(viaFlag.stdout).requiredClass, 'economy');
});

test('snapshot: normaliza la status line con observedAt explícito', async t => {
  const { dir, write } = await workspace(t);
  const input = await write('statusline.json', { session_id: 'secret-session', model: { id: 'claude-opus-5-5' },
    rate_limits: { five_hour: { used_percentage: 10, resets_at: 1_800_003_600 } } });
  const r = await brix(['cuvee', 'snapshot', '--adapter', 'claude-code-statusline', '--input', input,
    '--observed-at', String(NOW), '--evidence-ref', 'fixture:cli'], dir);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.metrics.capacity.included.value[0].usedPercent, 10);
  assert.ok(!r.stdout.includes('secret-session'));
  const missing = await brix(['cuvee', 'snapshot', '--adapter', 'claude-code-statusline', '--input', input], dir);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--observed-at/);
});

test('snapshot: OpenAI sin fuente soportada devuelve unavailable', async t => {
  const { dir } = await workspace(t);
  const r = await brix(['cuvee', 'snapshot', '--adapter', 'openai-codex', '--observed-at', String(NOW)], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).provenance.method, 'unavailable');
});

test('simulate: valida el corpus y sale con 1 si falla una expectativa', async t => {
  const { dir, write } = await workspace(t);
  const ok = await write('corpus.json', corpus());
  const r = await brix(['cuvee', 'simulate', '--scenarios', ok, '--catalog', CATALOG], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).verdict, 'validated');
  const broken = corpus();
  broken.scenarios[0].expect.candidateId = 'claude-opus';
  const bad = await write('broken.json', broken);
  const r2 = await brix(['cuvee', 'simulate', '--scenarios', bad, '--catalog', CATALOG], dir);
  assert.equal(r2.code, 1);
  assert.equal(JSON.parse(r2.stdout).verdict, 'failed');
});

test('export: genera cuvee.export.v1 desde un registro', async t => {
  const { dir, write } = await workspace(t);
  const ledger = await write('ledger.json', { version: 'cuvee.ledger.v1', entries: [] });
  const r = await brix(['cuvee', 'export', '--ledger', ledger, '--generated-at', String(NOW)], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).summary.decisions, 0);
});

test('errores de uso: diagnóstico accionable y código 2', async t => {
  const { dir, write } = await workspace(t);
  const cases = [
    [['cuvee'], /subcomando/],
    [['cuvee', 'recommend', '--catalog', CATALOG, '--now', '1'], /--request/],
    [['cuvee', 'recommend', '--request', 'nope.json', '--catalog', CATALOG, '--now', '1'], /no se pudo leer/],
    [['cuvee', 'recommend', '--bogus', 'x'], /desconocida/],
    [['cuvee', 'snapshot', '--adapter', 'scrape-browser', '--observed-at', '1'], /adapter/],
  ];
  for (const [args, pattern] of cases) {
    const r = await brix(args, dir);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, pattern);
  }
  const badReq = await write('bad.json', { version: 'cuvee.request.v1' });
  const r = await brix(['cuvee', 'recommend', '--request', badReq, '--catalog', CATALOG, '--now', '1'], dir);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /request\./);
});

test('la ayuda general de brix menciona cuvee', async t => {
  const { dir } = await workspace(t);
  const r = await brix([], dir);
  assert.match(r.stdout, /brix cuvee recommend/);
});
