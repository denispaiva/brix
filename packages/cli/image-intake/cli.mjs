import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CONTEXT_STAGES } from './contract.mjs';
import { intakeImage } from './engine.mjs';
import { ImageIntakeError } from './errors.mjs';
import {
  renderImageIntakeCompactMarkdown,
  renderImageIntakeMarkdown,
} from './render.mjs';

const VALUE_FLAGS = new Set([
  'input',
  'purpose',
  'driver',
  'driver-sha256',
  'fields',
  'driver-config',
  'secret',
  'context-stage',
  'format',
  'out',
  'cache-dir',
  'max-wait',
]);
const BOOLEAN_FLAGS = new Set(['allow-network']);

function invocationError(message, code = 'invalid_arguments') {
  return new ImageIntakeError(code, message, { exitCode: 2 });
}

function collectFlags(argv) {
  const flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) {
      throw invocationError(`Unexpected positional argument: ${argument}`);
    }

    const equalsAt = argument.indexOf('=');
    const name = argument.slice(2, equalsAt === -1 ? undefined : equalsAt);
    if (!VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name)) {
      throw invocationError(`Unknown option: --${name}`);
    }

    let value;
    if (BOOLEAN_FLAGS.has(name)) {
      if (equalsAt !== -1) {
        throw invocationError(`--${name} does not accept a value`);
      }
      value = true;
    } else if (equalsAt !== -1) {
      value = argument.slice(equalsAt + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw invocationError(`--${name} requires a value`);
      }
      index += 1;
    }

    if (value === '') throw invocationError(`--${name} requires a non-empty value`);
    if (flags.has(name) && name !== 'secret') {
      throw invocationError(`--${name} may be provided only once`);
    }
    const values = flags.get(name) ?? [];
    values.push(value);
    flags.set(name, values);
  }
  return flags;
}

function single(flags, name, fallback = null) {
  return flags.has(name) ? flags.get(name)[0] : fallback;
}

export function parseImageIntakeArgs(argv, env = process.env) {
  if (!Array.isArray(argv)) throw invocationError('argv must be an array');
  const flags = collectFlags(argv);
  const inputPath = single(flags, 'input');
  const purpose = single(flags, 'purpose');
  const driverPath = single(flags, 'driver');
  const expectedDriverSha256 = single(flags, 'driver-sha256');
  for (const [name, value] of [
    ['input', inputPath],
    ['purpose', purpose],
    ['driver', driverPath],
    ['driver-sha256', expectedDriverSha256],
  ]) {
    if (value === null) throw invocationError(`Missing required option: --${name}`);
  }
  if (!/^[a-f0-9]{64}$/.test(expectedDriverSha256)) {
    throw invocationError('--driver-sha256 must be a lowercase SHA-256 hex value');
  }

  const contextStage = single(flags, 'context-stage', 'unknown');
  if (!CONTEXT_STAGES.includes(contextStage)) {
    throw invocationError(
      `--context-stage must be one of ${CONTEXT_STAGES.join(', ')}`,
    );
  }
  const format = single(flags, 'format', 'markdown');
  if (!['markdown', 'compact', 'json'].includes(format)) {
    throw invocationError('--format must be markdown, compact or json');
  }

  const fieldsValue = single(flags, 'fields', '');
  const fields = fieldsValue === ''
    ? []
    : fieldsValue.split(',').map((field) => field.trim());
  if (fields.some((field) => field.length === 0)) {
    throw invocationError('--fields contains an empty field name');
  }

  const secondsValue = single(flags, 'max-wait', '25');
  const seconds = Number(secondsValue);
  const maxWaitMs = seconds * 1000;
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(maxWaitMs)) {
    throw invocationError('--max-wait must be a positive finite number');
  }

  const secretEntries = new Map();
  const bindingEntries = new Map();
  for (const binding of flags.get('secret') ?? []) {
    const equalsAt = binding.indexOf('=');
    if (equalsAt <= 0 || equalsAt === binding.length - 1) {
      throw invocationError('--secret must use logicalName=ENVIRONMENT_VARIABLE');
    }
    const logicalName = binding.slice(0, equalsAt);
    const environmentName = binding.slice(equalsAt + 1);
    if (secretEntries.has(logicalName)) {
      throw invocationError(`Secret binding ${logicalName} was provided more than once`);
    }
    if (!Object.hasOwn(env, environmentName) || env[environmentName] === '') {
      throw invocationError(
        `Secret binding ${logicalName} is unavailable in the environment`,
        'missing_secret',
      );
    }
    secretEntries.set(logicalName, env[environmentName]);
    bindingEntries.set(logicalName, environmentName);
  }

  const secrets = Object.fromEntries(secretEntries);
  const secretBindingNames = Object.fromEntries(bindingEntries);

  return {
    inputPath,
    purpose,
    driverPath,
    expectedDriverSha256,
    fields,
    driverConfigPath: single(flags, 'driver-config'),
    secrets,
    secretBindingNames,
    contextStage,
    format,
    outPath: single(flags, 'out'),
    cacheDir: single(flags, 'cache-dir'),
    allowNetwork: flags.has('allow-network'),
    maxWaitMs,
  };
}

async function loadDriverConfig(cwd, driverConfigPath) {
  if (driverConfigPath === null) return {};
  let value;
  try {
    value = JSON.parse(
      await readFile(path.resolve(cwd, driverConfigPath), 'utf8'),
    );
  } catch {
    throw invocationError('Driver config must be a readable JSON object');
  }
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw invocationError('Driver config must be a JSON object');
  }
  return value;
}

async function writeOutput(cwd, outPath, output) {
  try {
    await writeFile(path.resolve(cwd, outPath), output, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    const code = error?.code === 'EEXIST' ? 'output_exists' : 'output_write_failed';
    const message = error?.code === 'EEXIST'
      ? 'Output path already exists; refusing to overwrite it'
      : 'Output path could not be written';
    throw new ImageIntakeError(code, message);
  }
}

export async function runImageIntakeCli(
  argv,
  {
    cwd = process.cwd(),
    env = process.env,
    stdout = console.log,
    stderr = console.error,
  } = {},
) {
  try {
    const parsed = parseImageIntakeArgs(argv, env);
    const driverConfig = await loadDriverConfig(cwd, parsed.driverConfigPath);
    const { result, cacheHit, cacheDiagnostic } = await intakeImage(
      {
        inputPath: parsed.inputPath,
        purpose: parsed.purpose,
        fields: parsed.fields,
        driverPath: parsed.driverPath,
        expectedDriverSha256: parsed.expectedDriverSha256,
        driverConfig,
        secrets: parsed.secrets,
        secretBindingNames: parsed.secretBindingNames,
        contextStage: parsed.contextStage,
        allowNetwork: parsed.allowNetwork,
        maxWaitMs: parsed.maxWaitMs,
        cacheDir: parsed.cacheDir,
      },
      { cwd },
    );

    const output = parsed.format === 'json'
      ? `${JSON.stringify(result, null, 2)}\n`
      : parsed.format === 'compact'
        ? renderImageIntakeCompactMarkdown(result)
        : renderImageIntakeMarkdown(result);
    if (parsed.outPath === null) stdout(output.trimEnd());
    else await writeOutput(cwd, parsed.outPath, output);

    if (cacheHit) stderr('image intake cache: hit');
    else if (cacheDiagnostic !== null) {
      stderr(`image intake cache: ${cacheDiagnostic}`);
    }
    return result.status === 'complete' ? 0 : 1;
  } catch (error) {
    const code = error instanceof ImageIntakeError ? error.code : 'unexpected_error';
    const message = error instanceof ImageIntakeError
      ? error.message
      : 'Image intake failed unexpectedly';
    stderr(`image intake [${code}]: ${message}`);
    return error instanceof ImageIntakeError && error.exitCode === 2 ? 2 : 1;
  }
}
