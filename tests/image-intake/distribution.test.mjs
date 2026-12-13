import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const packageDirectory = path.resolve(testDirectory, '../../packages/cli');

test('npm package contains the portable engine and optional macOS driver', async () => {
  const { stdout } = await execFileAsync(
    'npm',
    ['pack', '--dry-run', '--json'],
    { cwd: packageDirectory, encoding: 'utf8' },
  );
  const files = JSON.parse(stdout)[0].files.map((entry) => entry.path);

  for (const expected of [
    'image-intake/engine.mjs',
    'image-intake/cli.mjs',
    'image-intake/drivers/macos-vision.mjs',
    'image-intake/drivers/macos-vision.swift',
  ]) {
    assert.ok(files.includes(expected), `package is missing ${expected}`);
  }
});
