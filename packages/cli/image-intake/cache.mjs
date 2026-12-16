import {
  link,
  mkdir,
  open,
  readFile,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  IMAGE_INTAKE_SCHEMA_VERSION,
  deriveStatus,
  normalizeRequest,
  validateExtraction,
} from './contract.mjs';
import { ImageIntakeError } from './errors.mjs';
import { buildOperationId, stableJson } from './identity.mjs';
import { renderImageIntakeMarkdown } from './render.mjs';

function miss(diagnostic = null) {
  return { hit: false, result: null, capsule: null, diagnostic };
}

function cacheFile(cacheDir, operationId) {
  if (typeof cacheDir !== 'string' || cacheDir.length === 0) {
    throw new ImageIntakeError(
      'invalid_request',
      'cacheDir must be a non-empty path',
      { exitCode: 2 },
    );
  }
  if (!/^[a-f0-9]{64}$/.test(operationId)) {
    throw new ImageIntakeError(
      'invalid_request',
      'operationId must be a SHA-256 hex value',
      { exitCode: 2 },
    );
  }
  return path.join(cacheDir, `${operationId}.json`);
}

function plainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

function exactKeys(value, keys) {
  return (
    plainObject(value) &&
    stableJson(Object.keys(value).sort()) === stableJson([...keys].sort())
  );
}

function validateCompleteResult(result) {
  if (
    !exactKeys(result, [
      'schemaVersion',
      'operationId',
      'status',
      'source',
      'request',
      'driver',
      'method',
      'textBlocks',
      'visualFacts',
      'fieldValues',
      'unprocessedRegions',
      'warnings',
      'coverage',
      'metrics',
    ]) ||
    result.schemaVersion !== IMAGE_INTAKE_SCHEMA_VERSION ||
    result.status !== 'complete'
  ) {
    throw new TypeError('invalid canonical result');
  }
  if (
    !exactKeys(result.source, ['sha256', 'mime', 'width', 'height', 'bytes']) ||
    !/^[a-f0-9]{64}$/.test(result.source.sha256) ||
    !['image/png', 'image/jpeg'].includes(result.source.mime) ||
    !Number.isFinite(result.source.bytes) ||
    result.source.bytes < 0
  ) {
    throw new TypeError('invalid source');
  }
  for (const dimension of ['width', 'height']) {
    const value = result.source[dimension];
    if (value !== null && (!Number.isFinite(value) || value < 0)) {
      throw new TypeError('invalid source dimensions');
    }
  }

  if (
    !exactKeys(result.request, [
      'purpose',
      'fields',
      'contextStage',
      'driverConfig',
      'secretBindingNames',
    ])
  ) {
    throw new TypeError('invalid request');
  }
  const normalizedRequest = normalizeRequest(result.request);
  if (
    stableJson(normalizedRequest) !==
    stableJson({
      purpose: result.request.purpose,
      fields: result.request.fields,
      contextStage: result.request.contextStage,
    })
  ) {
    throw new TypeError('request is not normalized');
  }
  stableJson(result.request.driverConfig);
  stableJson(result.request.secretBindingNames);

  if (
    !exactKeys(result.driver, ['id', 'version', 'sha256', 'effects']) ||
    typeof result.driver.id !== 'string' ||
    result.driver.id.length === 0 ||
    typeof result.driver.version !== 'string' ||
    result.driver.version.length === 0 ||
    !/^[a-f0-9]{64}$/.test(result.driver.sha256) ||
    !exactKeys(result.driver.effects, ['network', 'writes']) ||
    typeof result.driver.effects.network !== 'boolean' ||
    result.driver.effects.writes !== false
  ) {
    throw new TypeError('invalid driver');
  }

  const expectedOperationId = buildOperationId({
    schemaVersion: result.schemaVersion,
    sourceSha256: result.source.sha256,
    purpose: result.request.purpose,
    fields: result.request.fields,
    driver: {
      id: result.driver.id,
      version: result.driver.version,
      sha256: result.driver.sha256,
    },
    driverConfig: result.request.driverConfig,
    secretBindingNames: result.request.secretBindingNames,
  });
  if (result.operationId !== expectedOperationId) {
    throw new TypeError('operation identity does not match result');
  }

  const extraction = {
    method: result.method,
    textBlocks: result.textBlocks,
    visualFacts: result.visualFacts,
    fieldValues: result.fieldValues,
    unprocessedRegions: result.unprocessedRegions,
    warnings: result.warnings,
    coverage: result.coverage,
    metrics: result.metrics,
  };
  validateExtraction(extraction, result.request.fields);
  if (deriveStatus(extraction, result.request.fields) !== result.status) {
    throw new TypeError('status does not match extraction evidence');
  }
  if (
    result.source.width !== (result.metrics.width ?? null) ||
    result.source.height !== (result.metrics.height ?? null)
  ) {
    throw new TypeError('source dimensions do not match extraction metrics');
  }
}

export async function readCachedResult(cacheDir, operationId) {
  if (cacheDir === null || cacheDir === undefined) return miss();
  const file = cacheFile(cacheDir, operationId);
  let serialized;
  try {
    serialized = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return miss();
    return miss('cache_unreadable');
  }

  let envelope;
  try {
    envelope = JSON.parse(serialized);
  } catch {
    return miss('cache_corrupt');
  }
  if (
    envelope === null ||
    typeof envelope !== 'object' ||
    Array.isArray(envelope) ||
    envelope.result === null ||
    typeof envelope.result !== 'object' ||
    typeof envelope.capsule !== 'string'
  ) {
    return miss('cache_corrupt');
  }

  const { result, capsule } = envelope;
  if (
    result.schemaVersion !== IMAGE_INTAKE_SCHEMA_VERSION ||
    result.operationId !== operationId
  ) {
    return miss('cache_incompatible');
  }
  if (result.status !== 'complete') return miss('cache_not_reusable');

  try {
    validateCompleteResult(result);
    if (renderImageIntakeMarkdown(result) !== capsule) {
      return miss('cache_corrupt');
    }
  } catch {
    return miss('cache_corrupt');
  }

  return { hit: true, result, capsule, diagnostic: null };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new ImageIntakeError(
      'driver_timeout',
      'Image intake exceeded its time limit',
    );
  }
}

export async function writeCachedResult(cacheDir, result, { signal } = {}) {
  throwIfAborted(signal);
  if (result?.status !== 'complete') {
    throw new ImageIntakeError(
      'cache_not_reusable',
      'Only complete image intake results can be cached',
    );
  }
  if (result.schemaVersion !== IMAGE_INTAKE_SCHEMA_VERSION) {
    throw new ImageIntakeError(
      'cache_incompatible',
      'Image intake result uses an incompatible schema',
    );
  }

  try {
    validateCompleteResult(result);
  } catch {
    throw new ImageIntakeError(
      'cache_invalid_result',
      'Image intake result does not match its canonical identity',
    );
  }

  const destination = cacheFile(cacheDir, result.operationId);
  const capsule = renderImageIntakeMarkdown(result);
  const serialized = stableJson({ result, capsule });
  const temporary = path.join(
    cacheDir,
    `.${result.operationId}.${randomUUID()}.tmp`,
  );
  let handle;

  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    throwIfAborted(signal);
    handle = await open(temporary, 'wx', 0o600);
    throwIfAborted(signal);
    await handle.writeFile(serialized, 'utf8');
    throwIfAborted(signal);
    await handle.sync();
    throwIfAborted(signal);
    await handle.close();
    handle = null;

    try {
      throwIfAborted(signal);
      await link(temporary, destination);
      return { written: true, capsule };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existing;
      try {
        existing = await readFile(destination, 'utf8');
      } catch {
        throw new ImageIntakeError(
          'cache_conflict',
          'Existing image intake cache entry cannot be compared',
        );
      }
      if (existing === serialized) return { written: false, capsule };
      throw new ImageIntakeError(
        'cache_conflict',
        'Existing image intake cache entry has different content',
      );
    }
  } catch (error) {
    if (error instanceof ImageIntakeError) throw error;
    throw new ImageIntakeError(
      'cache_write_failed',
      'Image intake cache could not be written',
    );
  } finally {
    if (handle !== null && handle !== undefined) await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}
