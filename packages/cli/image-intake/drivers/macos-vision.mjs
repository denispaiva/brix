import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ImageIntakeDriverError } from '../errors.mjs';

const SWIFT_PROGRAM = fileURLToPath(new URL('./macos-vision.swift', import.meta.url));
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;

function driverError(code) {
  return new ImageIntakeDriverError(code);
}

function normalizedRegion(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw driverError('macos_vision_invalid_output');
  }
  const region = {};
  for (const key of ['x', 'y', 'w', 'h']) {
    if (!Number.isFinite(value[key]) || value[key] < 0 || value[key] > 1) {
      throw driverError('macos_vision_invalid_output');
    }
    region[key] = value[key];
  }
  if (region.x + region.w > 1 + Number.EPSILON || region.y + region.h > 1 + Number.EPSILON) {
    throw driverError('macos_vision_invalid_output');
  }
  return region;
}

function parseSwiftOutput(serialized, request) {
  let output;
  try {
    output = JSON.parse(serialized);
  } catch {
    throw driverError('macos_vision_invalid_output');
  }
  if (
    output === null ||
    typeof output !== 'object' ||
    Array.isArray(output) ||
    !Number.isFinite(output.width) ||
    output.width <= 0 ||
    !Number.isFinite(output.height) ||
    output.height <= 0 ||
    !Number.isFinite(output.durationMs) ||
    output.durationMs < 0 ||
    !Array.isArray(output.blocks)
  ) {
    throw driverError('macos_vision_invalid_output');
  }

  const textBlocks = output.blocks.map((block) => {
    if (
      block === null ||
      typeof block !== 'object' ||
      Array.isArray(block) ||
      typeof block.text !== 'string' ||
      block.text.length === 0 ||
      !Number.isFinite(block.confidence) ||
      block.confidence < 0 ||
      block.confidence > 1
    ) {
      throw driverError('macos_vision_invalid_output');
    }
    return {
      text: block.text,
      state: 'observed',
      region: normalizedRegion(block.region),
      providerConfidence: block.confidence,
    };
  });

  return {
    method: 'ocr_local',
    textBlocks,
    visualFacts: [],
    fieldValues: Object.fromEntries(
      request.fields.map((field) => [
        field,
        { value: null, state: 'missing', region: null },
      ]),
    ),
    unprocessedRegions: [],
    warnings: [
      'Text-only OCR cannot prove that all relevant text or visual facts were processed',
    ],
    coverage: {
      status: 'indeterminate',
      truncated: false,
      timedOut: false,
      indeterminateFields: [...request.fields],
    },
    metrics: {
      width: output.width,
      height: output.height,
      bytesProcessed: request.bytes.length,
      durationMs: output.durationMs,
    },
  };
}

function languagesFromConfig(config) {
  if (
    config === null ||
    typeof config !== 'object' ||
    Array.isArray(config)
  ) {
    throw driverError('macos_vision_invalid_config');
  }
  const keys = Object.keys(config);
  if (keys.some((key) => key !== 'languages')) {
    throw driverError('macos_vision_invalid_config');
  }
  const languages = config.languages ?? [];
  if (
    !Array.isArray(languages) ||
    languages.some(
      (language) => typeof language !== 'string' || language.length === 0,
    )
  ) {
    throw driverError('macos_vision_invalid_config');
  }
  return languages;
}

const SWIFT_ERROR_CODES = new Map([
  ['input_unreadable', 'macos_vision_input_unreadable'],
  ['unsupported_image', 'macos_vision_unsupported_image'],
  ['image_too_large', 'macos_vision_image_too_large'],
  ['vision_failed', 'macos_vision_failed'],
  ['output_failed', 'macos_vision_failed'],
]);

function runSwift({ spawnImpl, args, bytes, signal }) {
  if (signal?.aborted) return Promise.reject(driverError('macos_vision_aborted'));

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl('xcrun', args, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(
        driverError(
          error?.code === 'ENOENT'
            ? 'macos_vision_xcrun_unavailable'
            : 'macos_vision_failed',
        ),
      );
      return;
    }

    let settled = false;
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error === null) resolve(value);
      else reject(error);
    };
    const abort = () => {
      child.kill('SIGTERM');
      finish(driverError('macos_vision_aborted'));
    };
    signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      stdoutBytes += buffer.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        child.kill('SIGTERM');
        finish(driverError('macos_vision_invalid_output'));
        return;
      }
      stdout.push(buffer);
    });
    child.stderr.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      stderrBytes += buffer.length;
      if (stderrBytes <= MAX_STDERR_BYTES) stderr.push(buffer);
    });
    child.stdin.on('error', () => {
      finish(driverError('macos_vision_failed'));
    });
    child.on('error', (error) => {
      finish(
        driverError(
          error?.code === 'ENOENT'
            ? 'macos_vision_xcrun_unavailable'
            : 'macos_vision_failed',
        ),
      );
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const helperCode = stderrBytes <= MAX_STDERR_BYTES
          ? Buffer.concat(stderr).toString('utf8').trim()
          : '';
        finish(driverError(SWIFT_ERROR_CODES.get(helperCode) ?? 'macos_vision_failed'));
        return;
      }
      finish(null, Buffer.concat(stdout).toString('utf8'));
    });
    child.stdin.end(bytes);
  });
}

export function createMacOSVisionDriver({
  platform = process.platform,
  spawnImpl = spawn,
} = {}) {
  return {
    id: 'brix.macos-vision',
    version: '1.0.0',
    effects: { network: false, writes: false },
    formats: ['image/png', 'image/jpeg'],
    async extract(request, context = {}) {
      if (platform !== 'darwin') throw driverError('macos_vision_unavailable');
      const languages = languagesFromConfig(request.driverConfig ?? {});
      const args = [
        'swift',
        SWIFT_PROGRAM,
        '--stdin-mime',
        request.mime,
        ...languages.flatMap((language) => ['--language', language]),
      ];
      const serialized = await runSwift({
        spawnImpl,
        args,
        bytes: request.bytes,
        signal: context.signal,
      });
      return parseSwiftOutput(serialized, request);
    },
  };
}

export const imageIntakeDriver = createMacOSVisionDriver();
