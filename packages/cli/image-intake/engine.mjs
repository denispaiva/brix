import { open, readFile, realpath } from 'node:fs/promises';
import { registerHooks } from 'node:module';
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
import { ImageIntakeDriverError, ImageIntakeError } from './errors.mjs';
import { buildOperationId, sha256Hex, stableJson } from './identity.mjs';
import { MAX_INPUT_BYTES, detectImageMime } from './mime.mjs';

function publicError(error, fallbackCode, fallbackMessage, options) {
  if (error instanceof ImageIntakeError) return error;
  return new ImageIntakeError(fallbackCode, fallbackMessage, options);
}

const SAFE_DRIVER_ERRORS = new Map([
  ['macos_vision_unavailable', 'macOS Vision is unavailable on this platform'],
  ['macos_vision_xcrun_unavailable', 'macOS developer tools are unavailable'],
  ['macos_vision_invalid_config', 'macOS Vision driver configuration is invalid'],
  ['macos_vision_invalid_output', 'macOS Vision returned invalid output'],
  ['macos_vision_image_too_large', 'Image dimensions exceed the macOS Vision pixel limit'],
  ['macos_vision_unsupported_image', 'macOS Vision cannot decode this image'],
  ['macos_vision_input_unreadable', 'macOS Vision could not read the supplied image bytes'],
  ['macos_vision_failed', 'macOS Vision extraction failed'],
]);
const DRIVER_IMPORTS = new Map();

function throwIfAborted(signal) {
  if (signal.aborted) {
    throw new ImageIntakeError(
      'driver_timeout',
      'Image intake exceeded its time limit',
    );
  }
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
    const entries = [];
    const sanitizedKeys = new Set();
    for (const [key, item] of Object.entries(value)) {
      const sanitizedKey = sanitizeSecrets(key, secrets, seen);
      if (sanitizedKeys.has(sanitizedKey)) {
        throw new ImageIntakeError(
          'driver_output_invalid',
          'Image driver returned colliding keys after secret redaction',
        );
      }
      sanitizedKeys.add(sanitizedKey);
      entries.push([sanitizedKey, sanitizeSecrets(item, secrets, seen)]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

async function readInput(inputPath, openImpl = open) {
  let handle;
  try {
    handle = await openImpl(inputPath, 'r');
  } catch (cause) {
    throw new ImageIntakeError(
      'input_unreadable',
      `Cannot read image input: ${inputPath}`,
      { cause },
    );
  }
  try {
    const details = await handle.stat();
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

    const chunks = [];
    let total = 0;
    while (total <= MAX_INPUT_BYTES) {
      const buffer = Buffer.allocUnsafe(
        Math.min(64 * 1024, MAX_INPUT_BYTES + 1 - total),
      );
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        null,
      );
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_INPUT_BYTES) {
      throw new ImageIntakeError(
        'input_too_large',
        `Image input exceeds the ${MAX_INPUT_BYTES}-byte limit: ${inputPath}`,
      );
    }
    return Buffer.concat(chunks, total);
  } catch (cause) {
    if (cause instanceof ImageIntakeError) throw cause;
    throw new ImageIntakeError(
      'input_unreadable',
      `Cannot read image input: ${inputPath}`,
      { cause },
    );
  } finally {
    await handle.close().catch(() => {});
  }
}

async function loadDriver(
  driverPath,
  driverSha256,
  driverBytes,
  registerHooksImpl,
) {
  const moduleUrl = pathToFileURL(driverPath);
  moduleUrl.searchParams.set('sha256', driverSha256);
  const moduleHref = moduleUrl.href;
  let importPromise = DRIVER_IMPORTS.get(moduleHref);
  if (importPromise === undefined) {
    importPromise = importSnapshot();
    DRIVER_IMPORTS.set(moduleHref, importPromise);
  }

  async function importSnapshot() {
    let hooks = registerHooksImpl({
      load(url, context, nextLoad) {
        if (url === moduleHref) {
          deregister();
          return {
            format: 'module',
            source: driverBytes,
            shortCircuit: true,
          };
        }
        return nextLoad(url, context);
      },
    });
    function deregister() {
      if (hooks !== null) {
        hooks.deregister();
        hooks = null;
      }
    }
    try {
      return await import(moduleHref);
    } finally {
      deregister();
    }
  }

  let module;
  try {
    module = await importPromise;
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

async function fingerprintDriver(driverPath, expectedSha256, readDriver) {
  let bytes;
  try {
    bytes = await readDriver(driverPath);
  } catch {
    throw new ImageIntakeError(
      'driver_unavailable',
      `Cannot read image driver: ${driverPath}`,
    );
  }
  const sha256 = sha256Hex(bytes);
  if (expectedSha256 !== null && sha256 !== expectedSha256) {
    throw new ImageIntakeError(
      'driver_integrity_mismatch',
      'Image driver does not match the reviewed SHA-256',
    );
  }
  return { bytes, sha256 };
}

async function canonicalizeDriverPath(driverPath) {
  try {
    return await realpath(driverPath);
  } catch {
    throw new ImageIntakeError(
      'driver_unavailable',
      `Cannot resolve image driver: ${driverPath}`,
    );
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
    expectedDriverSha256,
    maxWaitMs,
    cacheDir = null,
  } = options;
  const cwd = deps.cwd ?? process.cwd();

  requirePath(inputPath, 'inputPath');
  requirePath(driverPath, 'driverPath');
  if (cacheDir !== null) requirePath(cacheDir, 'cacheDir');
  if (
    typeof expectedDriverSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(expectedDriverSha256)
  ) {
    throw new ImageIntakeError(
      'invalid_request',
      'expectedDriverSha256 must be a lowercase SHA-256 hex value',
      { exitCode: 2 },
    );
  }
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
    throw publicError(
      error,
      'invalid_request',
      'Image intake request is invalid',
      { exitCode: 2 },
    );
  }

  const resolvedInputPath = path.resolve(cwd, inputPath);
  const resolvedDriverPath = path.resolve(cwd, driverPath);
  const resolvedCacheDir = cacheDir === null ? null : path.resolve(cwd, cacheDir);
  const bytes = await readInput(resolvedInputPath, deps.openInput ?? open);
  throwIfAborted(signal);
  const mime = detectImageMime(bytes);
  if (mime === null) {
    throw new ImageIntakeError(
      'unsupported_image',
      `Image input is not a supported PNG or JPEG: ${resolvedInputPath}`,
    );
  }

  const canonicalDriverPath = await canonicalizeDriverPath(resolvedDriverPath);
  const { bytes: driverBytes, sha256: driverSha256 } = await fingerprintDriver(
    canonicalDriverPath,
    expectedDriverSha256,
    deps.readDriver ?? readFile,
  );
  throwIfAborted(signal);
  const driver = await loadDriver(
    canonicalDriverPath,
    driverSha256,
    driverBytes,
    deps.registerHooks ?? registerHooks,
  );
  throwIfAborted(signal);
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
    driver: {
      id: driver.id,
      version: driver.version,
      sha256: driverSha256,
    },
    driverConfig,
    secretBindingNames,
  });

  const readCache = deps.readCachedResult ?? readCachedResult;
  const writeCache = deps.writeCachedResult ?? writeCachedResult;
  const cached = await readCache(resolvedCacheDir, operationId);
  throwIfAborted(signal);
  if (cached.hit) {
    const result = {
      ...cached.result,
      request: {
        ...cached.result.request,
        contextStage: request.contextStage,
      },
    };
    return {
      result,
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
  } catch (error) {
    throwIfAborted(signal);
    if (
      error instanceof ImageIntakeDriverError &&
      SAFE_DRIVER_ERRORS.has(error.code)
    ) {
      throw new ImageIntakeError(
        error.code,
        SAFE_DRIVER_ERRORS.get(error.code),
      );
    }
    throw new ImageIntakeError('driver_failed', `Image driver ${driver.id} failed`);
  }
  throwIfAborted(signal);

  let extraction;
  try {
    extraction = sanitizeSecrets(rawExtraction, secrets);
    stableJson(extraction);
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
        sha256: driverSha256,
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
    throwIfAborted(signal);
    await writeCache(resolvedCacheDir, result, { signal });
    throwIfAborted(signal);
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
