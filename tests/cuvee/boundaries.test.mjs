import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const DIR = path.join(import.meta.dirname, '..', '..', 'packages', 'cli', 'cuvee');
const core = readdirSync(DIR).filter(f => f.endsWith('.mjs') && f !== 'cli.mjs');

test('el núcleo de Cuvée no tiene efectos ni dependencias externas', () => {
  assert.deepEqual(core.sort(), ['contract.mjs', 'engine.mjs', 'index.mjs', 'records.mjs', 'simulate.mjs', 'telemetry.mjs']);
  for (const file of core) {
    const src = readFileSync(path.join(DIR, file), 'utf8');
    const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map(m => m[1]);
    for (const spec of imports)
      assert.ok(spec.startsWith('./') || spec === '../agent-coordination/protocol.mjs', `${file} importa ${spec}`);
    for (const banned of [/process\.env/, /Date\.now\(/, /\bfetch\(/, /node:(fs|child_process|http|https|net|os)\b/])
      assert.ok(!banned.test(src), `${file} usa ${banned}`);
  }
});

test('el código de Cuvée no nombra rutas privadas, instancias ni credenciales', () => {
  for (const file of readdirSync(DIR)) {
    // Los comentarios pueden declarar lo que el módulo no hace; se revisa solo el código y los datos.
    const src = readFileSync(path.join(DIR, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const banned of [/solera/i, /\.vcx/, /\.claude\//, /\.codex/, /conductor/i, /api[_-]?key/i, /cookie/i])
      assert.ok(!banned.test(src), `${file} contiene ${banned}`);
  }
});

test('el CLI solo lee archivos indicados: sin escritura ni red', () => {
  const src = readFileSync(path.join(DIR, 'cli.mjs'), 'utf8');
  assert.ok(!/writeFile|mkdir|rm\(|fetch\(|child_process/.test(src));
});
