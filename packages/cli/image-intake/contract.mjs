export const IMAGE_INTAKE_SCHEMA_VERSION = '1.1.0';
export const CONTEXT_STAGES = Object.freeze([
  'pre_attach',
  'post_attach',
  'unknown',
]);

const TEXT_STATES = new Set(['observed', 'unclear']);
const FIELD_STATES = new Set(['observed', 'inferred', 'missing', 'unclear']);
const COVERAGE_STATES = new Set(['complete', 'partial', 'indeterminate']);

function fail(path, message) {
  throw new TypeError(`${path} ${message}`);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value, path) {
  if (!isPlainObject(value)) fail(path, 'must be an object');
}

function requireString(value, path, { empty = false } = {}) {
  if (typeof value !== 'string' || (!empty && value.length === 0)) {
    fail(path, empty ? 'must be a string' : 'must be a non-empty string');
  }
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') fail(path, 'must be boolean');
}

function rejectUnknownKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${path}.${key}`, 'is not supported');
  }
}

function validateRegion(value, path, { nullable = false } = {}) {
  if (nullable && value === null) return;
  requireObject(value, path);
  rejectUnknownKeys(value, new Set(['x', 'y', 'w', 'h']), path);
  for (const key of ['x', 'y', 'w', 'h']) {
    const number = value[key];
    if (!Number.isFinite(number) || number < 0 || number > 1) {
      fail(`${path}.${key}`, 'must be a finite normalized number');
    }
  }
  if (value.x + value.w > 1 + Number.EPSILON) {
    fail(path, 'must fit inside normalized width');
  }
  if (value.y + value.h > 1 + Number.EPSILON) {
    fail(path, 'must fit inside normalized height');
  }
}

function validateConfidence(value, path) {
  if (value === undefined || value === null) return;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    fail(path, 'must be null or a number from 0 to 1');
  }
}

export function normalizeRequest({
  purpose,
  fields = [],
  contextStage = 'unknown',
} = {}) {
  requireString(purpose, 'purpose');
  const normalizedPurpose = purpose.replace(/\s+/gu, ' ').trim();
  if (normalizedPurpose.length === 0) fail('purpose', 'must not be blank');
  if (!Array.isArray(fields)) fail('fields', 'must be an array');

  const normalizedFields = [];
  for (const [index, field] of fields.entries()) {
    requireString(field, `fields[${index}]`);
    const normalized = field.trim();
    if (normalized.length === 0) fail(`fields[${index}]`, 'must not be blank');
    normalizedFields.push(normalized);
  }

  if (!CONTEXT_STAGES.includes(contextStage)) {
    fail('contextStage', `must be one of ${CONTEXT_STAGES.join(', ')}`);
  }

  return {
    purpose: normalizedPurpose,
    fields: [...new Set(normalizedFields)].sort(),
    contextStage,
  };
}

export function validateDriverModule(module) {
  if (!isPlainObject(module) || !isPlainObject(module.imageIntakeDriver)) {
    fail('imageIntakeDriver', 'must be exported as an object');
  }
  const driver = module.imageIntakeDriver;
  requireString(driver.id, 'imageIntakeDriver.id');
  requireString(driver.version, 'imageIntakeDriver.version');
  requireObject(driver.effects, 'imageIntakeDriver.effects');
  rejectUnknownKeys(
    driver.effects,
    new Set(['network', 'writes']),
    'imageIntakeDriver.effects',
  );
  requireBoolean(driver.effects.network, 'imageIntakeDriver.effects.network');
  requireBoolean(driver.effects.writes, 'imageIntakeDriver.effects.writes');

  if (!Array.isArray(driver.formats) || driver.formats.length === 0) {
    fail('imageIntakeDriver.formats', 'must be a non-empty array');
  }
  for (const [index, format] of driver.formats.entries()) {
    requireString(format, `imageIntakeDriver.formats[${index}]`);
  }
  if (typeof driver.extract !== 'function') {
    fail('imageIntakeDriver.extract', 'must be a function');
  }
  return driver;
}

function validateTextBlock(block, index) {
  const path = `textBlocks[${index}]`;
  requireObject(block, path);
  rejectUnknownKeys(
    block,
    new Set(['text', 'state', 'region', 'providerConfidence']),
    path,
  );
  requireString(block.text, `${path}.text`);
  if (!TEXT_STATES.has(block.state)) {
    fail(`${path}.state`, 'must be observed or unclear');
  }
  if (block.region !== undefined) validateRegion(block.region, `${path}.region`, { nullable: true });
  validateConfidence(block.providerConfidence, `${path}.providerConfidence`);
}

function validateVisualFact(fact, index) {
  const path = `visualFacts[${index}]`;
  requireObject(fact, path);
  rejectUnknownKeys(fact, new Set(['fact', 'state', 'region']), path);
  requireString(fact.fact, `${path}.fact`);
  if (!TEXT_STATES.has(fact.state)) {
    fail(`${path}.state`, 'must be observed or unclear');
  }
  if (fact.region !== undefined) validateRegion(fact.region, `${path}.region`, { nullable: true });
}

function validateFieldValue(fieldValue, field) {
  const path = `fieldValues.${field}`;
  requireObject(fieldValue, path);
  rejectUnknownKeys(
    fieldValue,
    new Set(['value', 'state', 'region', 'providerConfidence']),
    path,
  );
  if (!FIELD_STATES.has(fieldValue.state)) {
    fail(`${path}.state`, 'has an unsupported state');
  }
  if (fieldValue.state === 'missing' && fieldValue.value !== null) {
    fail(`${path}.value`, 'must be null when state is missing');
  }
  if (fieldValue.state !== 'missing' && fieldValue.value === undefined) {
    fail(`${path}.value`, 'is required');
  }
  if (fieldValue.region !== undefined) {
    validateRegion(fieldValue.region, `${path}.region`, { nullable: true });
  }
  validateConfidence(fieldValue.providerConfidence, `${path}.providerConfidence`);
}

function validateUnprocessedRegion(item, index) {
  const path = `unprocessedRegions[${index}]`;
  requireObject(item, path);
  rejectUnknownKeys(item, new Set(['reason', 'relevant', 'region']), path);
  requireString(item.reason, `${path}.reason`);
  requireBoolean(item.relevant, `${path}.relevant`);
  if (item.region !== undefined) validateRegion(item.region, `${path}.region`, { nullable: true });
}

function validateCoverage(coverage, requestedFields) {
  requireObject(coverage, 'coverage');
  rejectUnknownKeys(
    coverage,
    new Set(['status', 'truncated', 'timedOut', 'indeterminateFields']),
    'coverage',
  );
  if (!COVERAGE_STATES.has(coverage.status)) {
    fail('coverage.status', 'must be complete, partial or indeterminate');
  }
  requireBoolean(coverage.truncated, 'coverage.truncated');
  requireBoolean(coverage.timedOut, 'coverage.timedOut');
  if (!Array.isArray(coverage.indeterminateFields)) {
    fail('coverage.indeterminateFields', 'must be an array');
  }
  const requested = new Set(requestedFields);
  for (const [index, field] of coverage.indeterminateFields.entries()) {
    requireString(field, `coverage.indeterminateFields[${index}]`);
    if (!requested.has(field)) {
      fail(`coverage.indeterminateFields[${index}]`, 'must name a requested field');
    }
  }
}

function validateMetrics(metrics) {
  requireObject(metrics, 'metrics');
  rejectUnknownKeys(
    metrics,
    new Set(['width', 'height', 'bytesProcessed', 'durationMs', 'providerUsage']),
    'metrics',
  );
  for (const key of ['width', 'height', 'bytesProcessed', 'durationMs']) {
    const value = metrics[key];
    if (value !== undefined && value !== null && (!Number.isFinite(value) || value < 0)) {
      fail(`metrics.${key}`, 'must be null or a non-negative finite number');
    }
  }
  if (
    metrics.providerUsage !== undefined &&
    metrics.providerUsage !== null &&
    !isPlainObject(metrics.providerUsage)
  ) {
    fail('metrics.providerUsage', 'must be null or an object');
  }
}

export function validateExtraction(extraction, requestedFields = []) {
  requireObject(extraction, 'extraction');
  rejectUnknownKeys(
    extraction,
    new Set([
      'method',
      'textBlocks',
      'visualFacts',
      'fieldValues',
      'unprocessedRegions',
      'warnings',
      'coverage',
      'metrics',
    ]),
    'extraction',
  );
  requireString(extraction.method, 'method');

  for (const key of ['textBlocks', 'visualFacts', 'unprocessedRegions', 'warnings']) {
    if (!Array.isArray(extraction[key])) fail(key, 'must be an array');
  }
  extraction.textBlocks.forEach(validateTextBlock);
  extraction.visualFacts.forEach(validateVisualFact);
  extraction.unprocessedRegions.forEach(validateUnprocessedRegion);
  extraction.warnings.forEach((warning, index) => requireString(warning, `warnings[${index}]`));

  requireObject(extraction.fieldValues, 'fieldValues');
  const requested = new Set(requestedFields);
  for (const field of requested) {
    if (!Object.hasOwn(extraction.fieldValues, field)) {
      fail(`fieldValues.${field}`, 'is required');
    }
  }
  for (const [field, value] of Object.entries(extraction.fieldValues)) {
    if (!requested.has(field)) fail(`fieldValues.${field}`, 'was not requested');
    validateFieldValue(value, field);
  }

  validateCoverage(extraction.coverage, requestedFields);
  validateMetrics(extraction.metrics);
  return extraction;
}

export function deriveStatus(extraction, requestedFields = []) {
  validateExtraction(extraction, requestedFields);
  const hasUsableObservation =
    extraction.textBlocks.length > 0 ||
    extraction.visualFacts.length > 0 ||
    requestedFields.some((field) => Object.hasOwn(extraction.fieldValues, field));

  if (!hasUsableObservation) return 'failed';

  const incomplete =
    extraction.coverage.status !== 'complete' ||
    extraction.coverage.truncated ||
    extraction.coverage.timedOut ||
    extraction.coverage.indeterminateFields.length > 0 ||
    extraction.unprocessedRegions.some((item) => item.relevant);

  return incomplete ? 'partial' : 'complete';
}
