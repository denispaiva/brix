import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  IMAGE_INTAKE_SCHEMA_VERSION,
  deriveStatus,
  normalizeRequest,
  validateDriverModule,
  validateExtraction,
} from './contract.mjs';
import { readCachedResult, writeCachedResult } from './cache.mjs';
import { ImageIntakeError } from './errors.mjs';
import { buildOperationId, sha256Hex, stableJson } from './identity.mjs';
import { MAX_INPUT_BYTES, detectImageMime } from './mime.mjs';

function publicError(error, fallbackCode, fallbackMessage) {
  if (error instanceof ImageIntakeError) return error;
  return new ImageIntakeError(fallbackCode, fallbackMessage);
}

function requirePath(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ImageIntakeError(
      'invalid_request',
      `${name} must be a non-empty path`,
      { exitCode: 2 },
    );
  }
}

function requirePlainObject(value, name) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new ImageIntakeError(
      'invalid_request',
      `${name} must be an object`,
      { exitCode: 2 },
    );
  }
}

function validateSecretBindings(secrets, secretBindingNames) {
  requirePlainObject(secrets, 'secrets');
  requirePlainObject(secretBindingNames, 'secretBindingNames');
  const secretKeys = Object.keys(secrets).sort();
  const bindingKeys = Object.keys(secretBindingNames).sort();
  if (stableJson(secretKeys) !== stableJson(bindingKeys)) {
    throw new ImageIntakeError(
      'invalid_request',
      'Every secret must have exactly one named environment binding',
      { exitCode: 2 },
    );
  }
  for (const key of secretKeys) {
    if (typeof secrets[key] !== 'string' || secrets[key].length === 0) {
      throw new ImageIntakeError(
        'invalid_request',
        `Secret ${key} must be a non-empty string`,
        { exitCode: 2 },
      );
    }
    if (
      typeof secretBindingNames[key] !== 'string' ||
      secretBindingNames[key].length === 0
    ) {
      throw new ImageIntakeError(
        'invalid_request',
        `Secret binding ${key} must be a non-empty name`,
        { exitCode: 2 },
      );
    }
  }
}

function sanitizeSecrets(value, secrets, seen = new Set()) {
  if (typeof value === 'string') {
    let sanitized = value;
    const ordered = Object.entries(secrets).sort(
      ([firstName, first], [secondName, second]) =>
        second.length - first.length || firstName.localeCompare(secondName),
    );
    for (const [name, secret] of ordered) {
      sanitized = sanitized.split(secret).join(`[REDACTED_SECRET:${name}]`);
    }
    return sanitized;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) {
    throw new ImageIntakeError(
      'driver_output_invalid',
      'Image driver returned a circular result',
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeSecrets(item, secrets, seen));
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        sanitizeSecrets(item, secrets, seen),
      ]),
    );
  } finally {
    seen.delete(value);
  }
}

async function readInput(inputPath) {
  let details;
  try {
    details = await stat(inputPath);
  } catch (cause) {
    throw new ImageIntakeError(
      'input_unreadable',
      `Cannot read image input: ${inputPath}`,
      { cause },
    );
  }
  if (!details.isFile()) {
    throw new ImageIntakeError(
      'input_unreadable',
      `Image input is not a file: ${inputPath}`,
    );
  }
  if (details.size > MAX_INPUT_BYTES) {
    throw new ImageIntakeError(
      'input_too_large',
      `Image input exceeds the ${MAX_INPUT_BYTES}-byte limit: ${inputPath}`,
    );
  }

  try {
    return await readFile(inputPath);
  } catch (cause) {
    throw new ImageIntakeError(
      'input_unreadable',
      `Cannot read image input: ${inputPath}`,
      { cause },
    );
  }
}

async function loadDriver(driverPath) {
  let module;
  try {
    module = await import(pathToFileURL(driverPath).href);
  } catch {
    throw new ImageIntakeError(
      'driver_unavailable',
      `Cannot load image driver: ${driverPath}`,
    );
  }
  try {
    return validateDriverModule(module);
  } catch (error) {
    throw publicError(error, 'driver_invalid', 'Image driver contract is invalid');
  }
}

function validateDriverEffects(driver, allowNetwork) {
  if (driver.effects.writes) {
    throw new ImageIntakeError(
      'driver_writes_not_supported',
      `Image driver ${driver.id} declares writes, which v1 does not support`,
    );
  }
  if (driver.effects.network && !allowNetwork) {
    throw new ImageIntakeError(
      'network_not_allowed',
      `Image driver ${driver.id} requires explicit network permission`,
    );
  }
}

async function executeIntake(options, deps, signal) {
  const {
    inputPath,
    purpose,
    fields = [],
    driverPath,
    driverConfig = {},
    secrets = {},
    secretBindingNames = {},
    contextStage = 'unknown',
    allowNetwork = false,
    maxWaitMs,
    cacheDir = null,
  } = options;
  const cwd = deps.cwd ?? process.cwd();

  requirePath(inputPath, 'inputPath');
  requirePath(driverPath, 'driverPath');
  if (cacheDir !== null) requirePath(cacheDir, 'cacheDir');
  requirePlainObject(driverConfig, 'driverConfig');
  validateSecretBindings(secrets, secretBindingNames);
  if (typeof allowNetwork !== 'boolean') {
    throw new ImageIntakeError(
      'invalid_request',
      'allowNetwork must be boolean',
      { exitCode: 2 },
    );
  }

  let request;
  try {
    request = normalizeRequest({ purpose, fields, contextStage });
    stableJson(driverConfig);
    stableJson(secretBindingNames);
  } catch (error) {
    throw publicError(error, 'invalid_request', 'Image intake request is invalid');
  }

  const resolvedInputPath = path.resolve(cwd, inputPath);
  const resolvedDriverPath = path.resolve(cwd, driverPath);
  const resolvedCacheDir = cacheDir === null ? null : path.resolve(cwd, cacheDir);
  const bytes = await readInput(resolvedInputPath);
  if (signal.aborted) {
    throw new ImageIntakeError('driver_timeout', 'Image intake exceeded its time limit');
  }
  const mime = detectImageMime(bytes);
  if (mime === null) {
    throw new ImageIntakeError(
      'unsupported_image',
      `Image input is not a supported PNG or JPEG: ${resolvedInputPath}`,
    );
  }

  const driver = await loadDriver(resolvedDriverPath);
  if (signal.aborted) {
    throw new ImageIntakeError('driver_timeout', 'Image intake exceeded its time limit');
  }
  if (!driver.formats.includes(mime)) {
    throw new ImageIntakeError(
      'unsupported_driver_format',
      `Image driver ${driver.id} does not support ${mime}`,
    );
  }
  validateDriverEffects(driver, allowNetwork);

  const sourceSha256 = sha256Hex(bytes);
  const operationId = buildOperationId({
    schemaVersion: IMAGE_INTAKE_SCHEMA_VERSION,
    sourceSha256,
    purpose: request.purpose,
    fields: request.fields,
    driver: { id: driver.id, version: driver.version },
    driverConfig,
    secretBindingNames,
  });

  const cached = await readCachedResult(resolvedCacheDir, operationId);
  if (cached.hit) {
    return {
      result: cached.result,
      cacheHit: true,
      cacheDiagnostic: null,
    };
  }

  let rawExtraction;
  try {
    rawExtraction = await driver.extract(
      {
        inputPath: resolvedInputPath,
        bytes,
        mime,
        sha256: sourceSha256,
        purpose: request.purpose,
        fields: request.fields,
        maxWaitMs,
        driverConfig,
      },
      {
        signal,
        permissions: {
          network: driver.effects.network && allowNetwork,
          writes: false,
        },
        secrets: { ...secrets },
      },
    );
  } catch {
    if (signal.aborted) {
      throw new ImageIntakeError('driver_timeout', 'Image intake exceeded its time limit');
    }
    throw new ImageIntakeError('driver_failed', `Image driver ${driver.id} failed`);
  }

  let extraction;
  try {
    extraction = sanitizeSecrets(rawExtraction, secrets);
    validateExtraction(extraction, request.fields);
  } catch (error) {
    throw publicError(
      error,
      'driver_output_invalid',
      `Image driver ${driver.id} returned an invalid result`,
    );
  }

  const result = {
      schemaVersion: IMAGE_INTAKE_SCHEMA_VERSION,
      operationId,
      status: deriveStatus(extraction, request.fields),
      source: {
        sha256: sourceSha256,
        mime,
        width: extraction.metrics.width ?? null,
        height: extraction.metrics.height ?? null,
        bytes: bytes.byteLength,
      },
      request: {
        ...request,
        driverConfig,
        secretBindingNames,
      },
      driver: {
        id: driver.id,
        version: driver.version,
        effects: { ...driver.effects },
      },
      method: extraction.method,
      textBlocks: extraction.textBlocks,
      visualFacts: extraction.visualFacts,
      fieldValues: extraction.fieldValues,
      unprocessedRegions: extraction.unprocessedRegions,
      warnings: extraction.warnings,
      coverage: extraction.coverage,
      metrics: extraction.metrics,
  };

  if (
    resolvedCacheDir !== null &&
    cached.diagnostic === null &&
    result.status === 'complete'
  ) {
    await writeCachedResult(resolvedCacheDir, result);
  }

  return {
    result,
    cacheHit: false,
    cacheDiagnostic: cached.diagnostic,
  };
}

export async function intakeImage(options = {}, deps = {}) {
  const maxWaitMs = options.maxWaitMs ?? 25_000;
  if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) {
    throw new ImageIntakeError(
      'invalid_request',
      'maxWaitMs must be a positive finite number',
      { exitCode: 2 },
    );
  }

  const controller = new AbortController();
  let timeout;
  const timeoutPromise = new Promise((resolve, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(
        new ImageIntakeError(
          'driver_timeout',
          'Image intake exceeded its time limit',
        ),
      );
    }, maxWaitMs);
  });

  try {
    return await Promise.race([
      executeIntake({ ...options, maxWaitMs }, deps, controller.signal),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
