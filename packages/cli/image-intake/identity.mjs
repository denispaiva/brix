import { createHash } from 'node:crypto';

function canonicalize(value, path, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must be finite`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (value === undefined) throw new TypeError(`${path} cannot be undefined`);
  if (typeof value !== 'object') {
    throw new TypeError(`${path} cannot contain ${typeof value}`);
  }
  if (seen.has(value)) throw new TypeError(`${path} cannot be circular`);
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item, index) => canonicalize(item, `${path}[${index}]`, seen));
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path} must contain only plain objects`);
    }

    const result = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize(value[key], `${path}.${key}`, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function stableJson(value) {
  return JSON.stringify(canonicalize(value, 'value', new Set()));
}

export function sha256Hex(value) {
  if (typeof value !== 'string' && !ArrayBuffer.isView(value)) {
    throw new TypeError('sha256Hex expects a string or byte view');
  }
  return createHash('sha256').update(value).digest('hex');
}

export function buildOperationId({
  schemaVersion,
  sourceSha256,
  purpose,
  fields,
  driver,
  driverConfig,
  secretBindingNames,
}) {
  return sha256Hex(
    stableJson({
      schemaVersion,
      sourceSha256,
      purpose,
      fields,
      driver,
      driverConfig,
      secretBindingNames,
    }),
  );
}
