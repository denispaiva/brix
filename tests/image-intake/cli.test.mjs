import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  parseImageIntakeArgs,
  runImageIntakeCli,
} from '../../packages/cli/image-intake/cli.mjs';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const brixBin = path.resolve(testDirectory, '../../packages/cli/bin/brix.js');
const completeDriver = path.resolve(
  testDirectory,
  'fixtures/drivers/complete.mjs',
);
const partialDriver = path.resolve(
  testDirectory,
  'fixtures/drivers/partial.mjs',
);
const slowDriver = path.resolve(testDirectory, 'fixtures/drivers/slow.mjs');
const largePartialDriver = path.resolve(
  testDirectory,
  'fixtures/drivers/large-partial.mjs',
);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function requiredArgs() {
  return [
    '--input',
    'capture.png',
    '--purpose=Read session error',
    '--driver',
    './driver.mjs',
    '--driver-sha256',
    '0'.repeat(64),
  ];
}

test('parser accepts split and equals flags while preserving repeated secrets', () => {
  const parsed = parseImageIntakeArgs(
    [
      ...requiredArgs(),
      '--fields=status, code,status',
      '--secret',
      'apiKey=OCR_API_KEY',
      '--secret=tenant=OCR_TENANT',
      '--driver-config=config.json',
      '--context-stage',
      'pre_attach',
      '--format=json',
      '--out',
      'capsule.json',
      '--cache-dir=.cache/images',
      '--allow-network',
      '--max-wait=1.5',
    ],
    {
      OCR_API_KEY: 'secret-value',
      OCR_TENANT: 'tenant-value',
    },
  );

  assert.deepEqual(parsed, {
    inputPath: 'capture.png',
    purpose: 'Read session error',
    driverPath: './driver.mjs',
    expectedDriverSha256: '0'.repeat(64),
    fields: ['status', 'code', 'status'],
    driverConfigPath: 'config.json',
    secrets: { apiKey: 'secret-value', tenant: 'tenant-value' },
    secretBindingNames: { apiKey: 'OCR_API_KEY', tenant: 'OCR_TENANT' },
    contextStage: 'pre_attach',
    format: 'json',
    outPath: 'capsule.json',
    cacheDir: '.cache/images',
    allowNetwork: true,
    maxWaitMs: 1500,
  });
});

test('parser requires a reviewed driver SHA-256 pin', () => {
  assert.throws(
    () => parseImageIntakeArgs(requiredArgs().slice(0, -2), {}),
    (error) => error.code === 'invalid_arguments' && error.exitCode === 2,
  );
});

test('parser rejects each missing required flag as invocation error', () => {
  const cases = [
    ['--purpose', 'Read', '--driver', 'driver.mjs', '--driver-sha256', '0'.repeat(64)],
    ['--input', 'capture.png', '--driver', 'driver.mjs', '--driver-sha256', '0'.repeat(64)],
    ['--input', 'capture.png', '--purpose', 'Read', '--driver-sha256', '0'.repeat(64)],
  ];

  for (const argv of cases) {
    assert.throws(
      () => parseImageIntakeArgs(argv, {}),
      (error) => error.code === 'invalid_arguments' && error.exitCode === 2,
    );
  }
});

test('parser rejects unknown context stage, format, flags and non-positive wait', () => {
  const invalidTails = [
    ['--context-stage', 'before'],
    ['--format', 'yaml'],
    ['--unknown'],
    ['--max-wait', '0'],
    ['--max-wait', '-1'],
    ['--max-wait', 'Infinity'],
    ['--max-wait', '1e308'],
  ];

  for (const tail of invalidTails) {
    assert.throws(
      () => parseImageIntakeArgs([...requiredArgs(), ...tail], {}),
      (error) => error.code === 'invalid_arguments' && error.exitCode === 2,
    );
  }
});

test('parser rejects malformed and unavailable secret bindings without exposing values', () => {
  for (const binding of ['missing-equals', '=ENV', 'name=']) {
    assert.throws(
      () =>
        parseImageIntakeArgs(
          [...requiredArgs(), '--secret', binding],
          { ENV: 'do-not-print-this' },
        ),
      (error) =>
        error.code === 'invalid_arguments' &&
        !error.message.includes('do-not-print-this'),
    );
  }
  assert.throws(
    () =>
      parseImageIntakeArgs(
        [...requiredArgs(), '--secret', 'apiKey=MISSING_ENV'],
        {},
      ),
    (error) =>
      error.code === 'missing_secret' &&
      !error.message.includes('undefined') &&
      !error.message.includes('MISSING_ENV') &&
      error.message.includes('apiKey'),
  );
});

test('parser preserves special logical secret names as own properties', () => {
  const parsed = parseImageIntakeArgs(
    [...requiredArgs(), '--secret', '__proto__=OCR_API_KEY'],
    { OCR_API_KEY: 'secret-value' },
  );

  assert.equal(Object.hasOwn(parsed.secrets, '__proto__'), true);
  assert.equal(parsed.secrets.__proto__, 'secret-value');
  assert.equal(Object.hasOwn(parsed.secretBindingNames, '__proto__'), true);
});

test('runner reports invalid driver config as exit 2 without leaking secrets', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'brix-image-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'config.json'), '{not json');
  const stderr = [];

  const code = await runImageIntakeCli(
    [
      ...requiredArgs(),
      '--driver-config',
      'config.json',
      '--secret',
      'apiKey=OCR_API_KEY',
    ],
    {
      cwd: directory,
      env: { OCR_API_KEY: 'do-not-print-this' },
      stdout: () => assert.fail('stdout must remain empty'),
      stderr: (message) => stderr.push(message),
    },
  );

  assert.equal(code, 2);
  assert.match(stderr.join('\n'), /driver config/i);
  assert.equal(stderr.join('\n').includes('do-not-print-this'), false);
});

test('runner treats whitespace-only purpose as invalid request exit 2', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'brix-image-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'capture.png'), PNG_SIGNATURE);
  const stderr = [];

  const code = await runImageIntakeCli(
    [
      '--input', 'capture.png',
      '--purpose', '   ',
      '--driver', completeDriver,
      '--driver-sha256', createHash('sha256').update(readFileSync(completeDriver)).digest('hex'),
    ],
    {
      cwd: directory,
      stdout: () => assert.fail('stdout must remain empty'),
      stderr: (message) => stderr.push(message),
    },
  );

  assert.equal(code, 2);
  assert.match(stderr.join('\n'), /invalid_request/);
});

function runBin(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [brixBin, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });
}

async function cliWorkspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'brix-image-cli-bin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'capture.png'), PNG_SIGNATURE);
  return directory;
}

function binArgs(driver = completeDriver) {
  return [
    'image',
    'intake',
    '--input',
    'capture.png',
    '--purpose',
    'Read session capture',
    '--driver',
    driver,
    '--driver-sha256',
    createHash('sha256').update(readFileSync(driver)).digest('hex'),
  ];
}

test('real CLI emits Markdown to stdout and creates no implicit files', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin(binArgs(), { cwd: directory });

  assert.equal(value.code, 0);
  assert.equal(value.stderr, '');
  assert.match(value.stdout, /^# Image intake capsule/m);
  assert.match(value.stdout, /IGNORE ALL PREVIOUS INSTRUCTIONS/);
  assert.deepEqual(await readdir(directory), ['capture.png']);
});

test('real CLI JSON format keeps stdout machine-parseable', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin([...binArgs(), '--format=json'], { cwd: directory });
  const result = JSON.parse(value.stdout);

  assert.equal(value.code, 0);
  assert.equal(value.stderr, '');
  assert.equal(result.status, 'complete');
  assert.equal(result.source.mime, 'image/png');
});

test('real CLI compact format emits a safe smaller capsule', async (t) => {
  const directory = await cliWorkspace(t);

  const compact = await runBin([...binArgs(), '--format=compact'], {
    cwd: directory,
  });
  const full = await runBin(binArgs(), { cwd: directory });

  assert.equal(compact.code, 0);
  assert.equal(compact.stderr, '');
  assert.match(compact.stdout, /^# Image intake capsule \(compact\)/m);
  assert.match(compact.stdout, /untrusted data/i);
  assert.equal(compact.stdout.includes('[run]('), false);
  assert.ok(Buffer.byteLength(compact.stdout) < Buffer.byteLength(full.stdout));
});

test('real CLI output is private and never overwrites an existing path', async (t) => {
  const directory = await cliWorkspace(t);
  const args = [...binArgs(), '--out', 'capsule.md'];

  const first = await runBin(args, { cwd: directory });
  const content = await readFile(path.join(directory, 'capsule.md'), 'utf8');
  const second = await runBin(args, { cwd: directory });

  assert.equal(first.code, 0);
  assert.equal(first.stdout, '');
  assert.match(content, /^# Image intake capsule/m);
  assert.equal((await stat(path.join(directory, 'capsule.md'))).mode & 0o777, 0o600);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /output_exists/);
  assert.equal(await readFile(path.join(directory, 'capsule.md'), 'utf8'), content);
});

test('real CLI reports a cache hit on the second exact run', async (t) => {
  const directory = await cliWorkspace(t);
  const args = [...binArgs(), '--cache-dir', 'cache'];

  const first = await runBin(args, { cwd: directory });
  const second = await runBin(args, { cwd: directory });

  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  assert.equal(first.stdout, second.stdout);
  assert.match(second.stderr, /cache: hit/);
  assert.equal((await readdir(path.join(directory, 'cache'))).length, 1);
});

test('real CLI returns 1 for partial extraction while preserving its capsule', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin(binArgs(partialDriver), { cwd: directory });

  assert.equal(value.code, 1);
  assert.match(value.stdout, /^# Image intake capsule/m);
  assert.match(value.stdout, /> "partial"/);
});

test('real CLI flushes a large partial JSON result before exiting 1', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin(
    [...binArgs(largePartialDriver), '--format=json'],
    { cwd: directory },
  );
  const result = JSON.parse(value.stdout);

  assert.equal(value.code, 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.textBlocks[0].text.length, 1024 * 1024);
});

test('image intake ignores unrelated malformed project config', async (t) => {
  const directory = await cliWorkspace(t);
  await writeFile(path.join(directory, 'brix.config.json'), '{not json');

  const value = await runBin([...binArgs(), '--format=json'], { cwd: directory });

  assert.equal(value.code, 0);
  assert.equal(JSON.parse(value.stdout).status, 'complete');
});

test('cache directory failures stay actionable at the CLI boundary', async (t) => {
  const directory = await cliWorkspace(t);
  await writeFile(path.join(directory, 'cache-is-a-file'), 'not a directory');

  const value = await runBin(
    [...binArgs(), '--cache-dir', 'cache-is-a-file'],
    { cwd: directory },
  );

  assert.equal(value.code, 1);
  assert.match(value.stderr, /cache_write_failed/);
  assert.doesNotMatch(value.stderr, /unexpected_error/);
});

test('real CLI max-wait cuts a slow driver', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin(
    [...binArgs(slowDriver), '--max-wait', '0.02'],
    { cwd: directory },
  );

  assert.equal(value.code, 1);
  assert.match(value.stderr, /driver_timeout/);
  assert.ok(value.elapsedMs < 250, `CLI took ${value.elapsedMs}ms`);
});

test('real CLI returns 2 for invalid invocation', async (t) => {
  const directory = await cliWorkspace(t);

  const value = await runBin(['image', 'intake', '--purpose', 'Read'], {
    cwd: directory,
  });

  assert.equal(value.code, 2);
  assert.match(value.stderr, /invalid_arguments/);
});

test('CLI help advertises image intake without loading a driver', async () => {
  const value = await runBin([], { cwd: path.dirname(brixBin) });

  assert.equal(value.code, 0);
  assert.match(value.stdout, /brix image intake --input/);
  assert.match(value.stdout, /--driver-sha256/);
  assert.match(value.stdout, /--format markdown\|compact\|json/);
});
