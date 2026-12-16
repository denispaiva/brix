import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import test from 'node:test';

import { intakeImage } from '../../packages/cli/image-intake/engine.mjs';
import {
  createMacOSVisionDriver,
  imageIntakeDriver,
} from '../../packages/cli/image-intake/drivers/macos-vision.mjs';

const execFileAsync = promisify(execFile);
const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const realDriverPath = path.resolve(
  testDirectory,
  '../../packages/cli/image-intake/drivers/macos-vision.mjs',
);
const swiftProgramPath = path.resolve(
  testDirectory,
  '../../packages/cli/image-intake/drivers/macos-vision.swift',
);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  name.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return chunk;
}

function pathologicalPng() {
  const width = 10_000;
  const height = 5_001;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([1, 0, 0, 0, 0], 8);
  const rowBytes = 1 + Math.ceil(width / 8);
  const pixels = Buffer.alloc(rowBytes * height);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function request(overrides = {}) {
  return {
    inputPath: '/tmp/session-capture.png',
    bytes: Buffer.from('image bytes'),
    mime: 'image/png',
    sha256: 'a'.repeat(64),
    purpose: 'Read session capture',
    fields: ['code', 'status'],
    maxWaitMs: 1000,
    driverConfig: { languages: ['es-AR', 'en-US'] },
    ...overrides,
  };
}

function fakeChild({
  stdout = '',
  stdoutChunks = null,
  stderr = '',
  code = 0,
  error = null,
  wait = false,
} = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.input = [];
  child.stdin.on('data', (chunk) => child.input.push(Buffer.from(chunk)));
  child.killedByTest = false;
  child.kill = () => {
    child.killedByTest = true;
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  if (!wait) {
    queueMicrotask(() => {
      if (error !== null) {
        child.emit('error', error);
        return;
      }
      if (stdoutChunks === null) child.stdout.end(stdout);
      else {
        for (const chunk of stdoutChunks) child.stdout.write(chunk);
        child.stdout.end();
      }
      child.stderr.end(stderr);
      child.emit('close', code, null);
    });
  }
  return child;
}

function spawnFixture(childOptions) {
  const calls = [];
  let child;
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    child = fakeChild(childOptions);
    return child;
  };
  return { spawnImpl, calls, child: () => child };
}

test('driver metadata declares local read-only PNG and JPEG OCR', () => {
  assert.equal(imageIntakeDriver.id, 'brix.macos-vision');
  assert.equal(imageIntakeDriver.version, '1.0.0');
  assert.deepEqual(imageIntakeDriver.effects, { network: false, writes: false });
  assert.deepEqual(imageIntakeDriver.formats, ['image/png', 'image/jpeg']);
});

test('adapter invokes xcrun without shell and converts Swift observations', async () => {
  const process = spawnFixture({
    stdout: JSON.stringify({
      width: 1200,
      height: 800,
      durationMs: 14,
      blocks: [
        {
          text: 'BRIX SESSION IMAGE 42',
          confidence: 0.93,
          region: { x: 0.1, y: 0.2, w: 0.7, h: 0.1 },
        },
      ],
    }),
  });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  const extraction = await driver.extract(request(), {
    signal: new AbortController().signal,
    permissions: { network: false, writes: false },
    secrets: { apiKey: 'must-not-reach-process' },
  });

  assert.equal(process.calls.length, 1);
  assert.equal(process.calls[0].command, 'xcrun');
  assert.deepEqual(process.calls[0].args.slice(0, 4), [
    'swift',
    process.calls[0].args[1],
    '--stdin-mime',
    'image/png',
  ]);
  assert.deepEqual(process.calls[0].args.slice(4), [
    '--language',
    'es-AR',
    '--language',
    'en-US',
  ]);
  assert.equal(process.calls[0].options.shell, false);
  assert.deepEqual(process.calls[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.deepEqual(Buffer.concat(process.child().input), request().bytes);
  assert.equal(JSON.stringify(process.calls).includes('/tmp/session-capture.png'), false);
  assert.equal(JSON.stringify(process.calls).includes('must-not-reach-process'), false);
  assert.deepEqual(extraction.textBlocks, [
    {
      text: 'BRIX SESSION IMAGE 42',
      state: 'observed',
      region: { x: 0.1, y: 0.2, w: 0.7, h: 0.1 },
      providerConfidence: 0.93,
    },
  ]);
  assert.deepEqual(extraction.fieldValues, {
    code: { value: null, state: 'missing', region: null },
    status: { value: null, state: 'missing', region: null },
  });
  assert.equal(extraction.method, 'ocr_local');
  assert.deepEqual(extraction.coverage, {
    status: 'indeterminate',
    truncated: false,
    timedOut: false,
    indeterminateFields: ['code', 'status'],
  });
  assert.deepEqual(extraction.metrics, {
    width: 1200,
    height: 800,
    bytesProcessed: 11,
    durationMs: 14,
  });
});

test('adapter marks OCR coverage indeterminate because missed content is unobservable', async () => {
  const process = spawnFixture({
    stdout: JSON.stringify({
      width: 1200,
      height: 800,
      durationMs: 14,
      blocks: [
        {
          text: 'VISIBLE HEADING',
          confidence: 0.99,
          region: { x: 0.1, y: 0.1, w: 0.5, h: 0.1 },
        },
      ],
    }),
  });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  const extraction = await driver.extract(request(), {
    signal: new AbortController().signal,
  });

  assert.deepEqual(extraction.coverage, {
    status: 'indeterminate',
    truncated: false,
    timedOut: false,
    indeterminateFields: ['code', 'status'],
  });
  assert.deepEqual(extraction.warnings, [
    'Text-only OCR cannot prove that all relevant text or visual facts were processed',
  ]);
});

test('adapter rejects non-macOS before spawning', async () => {
  let spawned = false;
  const driver = createMacOSVisionDriver({
    platform: 'linux',
    spawnImpl: () => {
      spawned = true;
    },
  });

  await assert.rejects(
    driver.extract(request(), { signal: new AbortController().signal }),
    (error) => error.message === 'macos_vision_unavailable',
  );
  assert.equal(spawned, false);
});

test('adapter reports unavailable xcrun without copying process details', async () => {
  const detail = 'private executable detail';
  const missing = Object.assign(new Error(detail), { code: 'ENOENT' });
  const process = spawnFixture({ error: missing });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  await assert.rejects(
    driver.extract(request(), { signal: new AbortController().signal }),
    (error) =>
      error.message === 'macos_vision_xcrun_unavailable' &&
      !error.message.includes(detail),
  );
});

test('adapter hides Swift stdout and stderr on process failure', async () => {
  const process = spawnFixture({
    stdout: 'OCR secret from stdout',
    stderr: 'compiler secret from stderr',
    code: 1,
  });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  await assert.rejects(
    driver.extract(request(), { signal: new AbortController().signal }),
    (error) =>
      error.message === 'macos_vision_failed' &&
      !error.message.includes('secret'),
  );
});

test('adapter maps only recognized Swift failure codes to actionable diagnostics', async () => {
  const process = spawnFixture({ stderr: 'image_too_large\n', code: 1 });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  await assert.rejects(
    driver.extract(request(), { signal: new AbortController().signal }),
    (error) => error.code === 'macos_vision_image_too_large',
  );
});

test('adapter rejects invalid Swift JSON without reflecting it', async () => {
  const process = spawnFixture({ stdout: '{invalid secret json' });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  await assert.rejects(
    driver.extract(request(), { signal: new AbortController().signal }),
    (error) =>
      error.message === 'macos_vision_invalid_output' &&
      !error.message.includes('secret'),
  );
});

test('adapter decodes UTF-8 correctly when a character spans stdout chunks', async () => {
  const serialized = Buffer.from(JSON.stringify({
    width: 10,
    height: 10,
    durationMs: 1,
    blocks: [{
      text: 'café',
      confidence: 0.9,
      region: { x: 0, y: 0, w: 1, h: 1 },
    }],
  }));
  const splitAt = serialized.indexOf(Buffer.from('é')) + 1;
  const process = spawnFixture({
    stdoutChunks: [serialized.subarray(0, splitAt), serialized.subarray(splitAt)],
  });
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });

  const extraction = await driver.extract(request(), {
    signal: new AbortController().signal,
  });

  assert.equal(extraction.textBlocks[0].text, 'café');
});

test('adapter kills the Swift process when the engine aborts', async () => {
  const process = spawnFixture({ wait: true });
  const controller = new AbortController();
  const driver = createMacOSVisionDriver({
    platform: 'darwin',
    spawnImpl: process.spawnImpl,
  });
  const extraction = driver.extract(request(), { signal: controller.signal });

  controller.abort();

  await assert.rejects(extraction, /macos_vision_aborted/);
  assert.equal(process.child().killedByTest, true);
});

test('macOS Vision extracts the synthetic session text through the engine', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS Vision is optional and this platform is not darwin');
    return;
  }
  try {
    await execFileAsync('xcrun', ['--find', 'swift']);
  } catch {
    t.skip('xcrun swift is unavailable');
    return;
  }

  const directory = await mkdtemp(path.join(tmpdir(), 'brix-vision-integration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputPath = path.join(directory, 'session-capture.png');
  const fixture = await readFile(
    path.join(testDirectory, 'fixtures/session-capture.png.base64'),
    'utf8',
  );
  await writeFile(inputPath, Buffer.from(fixture.replace(/\s+/gu, ''), 'base64'));

  const { result } = await intakeImage({
    inputPath,
    purpose: 'Read the synthetic session capture',
    driverPath: realDriverPath,
    expectedDriverSha256: createHash('sha256')
      .update(await readFile(realDriverPath))
      .digest('hex'),
    driverConfig: { languages: ['en-US'] },
    maxWaitMs: 60_000,
  });
  const text = result.textBlocks.map((block) => block.text).join(' ').toUpperCase();

  assert.equal(result.status, 'partial');
  assert.equal(result.method, 'ocr_local');
  assert.deepEqual(result.driver.effects, { network: false, writes: false });
  assert.deepEqual(result.warnings, [
    'Text-only OCR cannot prove that all relevant text or visual facts were processed',
  ]);
  for (const token of ['BRIX', 'SESSION', 'IMAGE', '42']) {
    assert.match(text, new RegExp(token));
  }
});

test('Swift helper rejects pathological image dimensions before OCR', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS Vision is optional and this platform is not darwin');
    return;
  }
  try {
    await execFileAsync('xcrun', ['--find', 'swift']);
  } catch {
    t.skip('xcrun swift is unavailable');
    return;
  }

  const directory = await mkdtemp(path.join(tmpdir(), 'brix-vision-large-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputPath = path.join(directory, 'pathological.png');
  await writeFile(inputPath, pathologicalPng());

  await assert.rejects(
    execFileAsync(
      'xcrun',
      ['swift', swiftProgramPath, '--input', inputPath],
      { encoding: 'utf8' },
    ),
    (error) => error.stdout === '' && error.stderr.trim() === 'image_too_large',
  );
});
