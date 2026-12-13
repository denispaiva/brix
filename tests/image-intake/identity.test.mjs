import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOperationId,
  sha256Hex,
  stableJson,
} from '../../packages/cli/image-intake/identity.mjs';

function identityParts(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    sourceSha256: 'a'.repeat(64),
    purpose: 'Read status',
    fields: ['code', 'status'],
    driver: { id: 'consumer.ocr', version: '1.0.0' },
    driverConfig: { languages: ['es', 'en'], quality: 'accurate' },
    secretBindingNames: { apiKey: 'OCR_API_KEY' },
    ...overrides,
  };
}

test('stableJson sorts object keys recursively without reordering arrays', () => {
  assert.equal(
    stableJson({ z: 1, nested: { b: 2, a: 1 }, array: ['z', 'a'] }),
    '{"array":["z","a"],"nested":{"a":1,"b":2},"z":1}',
  );
});

test('stableJson rejects values JSON cannot represent canonically', () => {
  assert.throws(() => stableJson({ missing: undefined }), /undefined/);
  assert.throws(() => stableJson({ value: Number.NaN }), /finite/);
});

test('stableJson preserves special own keys instead of mutating prototypes', () => {
  const special = JSON.parse('{"__proto__":42,"constructor":"value"}');

  assert.equal(
    stableJson(special),
    '{"__proto__":42,"constructor":"value"}',
  );
  assert.notEqual(stableJson(special), stableJson({ constructor: 'value' }));
});

test('sha256Hex hashes UTF-8 bytes', () => {
  assert.equal(
    sha256Hex('brix'),
    'f5cf54db6908c91965133489697f3606245c6620abf7d097035bba15cda813ec',
  );
});

test('buildOperationId is stable for equivalent object key order', () => {
  const first = buildOperationId(identityParts());
  const second = buildOperationId(
    identityParts({
      driverConfig: { quality: 'accurate', languages: ['es', 'en'] },
    }),
  );

  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, second);
});

test('buildOperationId changes for every material non-secret input', () => {
  const baseline = buildOperationId(identityParts());
  const variants = [
    { schemaVersion: '1.0.1' },
    { sourceSha256: 'b'.repeat(64) },
    { purpose: 'Read error' },
    { fields: ['code'] },
    { driver: { id: 'consumer.ocr', version: '2.0.0' } },
    { driverConfig: { languages: ['en'], quality: 'accurate' } },
    { secretBindingNames: { apiKey: 'ROTATED_OCR_API_KEY' } },
  ];

  for (const variant of variants) {
    assert.notEqual(buildOperationId(identityParts(variant)), baseline);
  }
});

test('buildOperationId has no secret-value parameter', () => {
  const parts = identityParts();
  assert.equal(buildOperationId({ ...parts, secrets: { apiKey: 'first' } }), buildOperationId(parts));
  assert.equal(buildOperationId({ ...parts, secrets: { apiKey: 'second' } }), buildOperationId(parts));
});

test('buildOperationId preserves distinct Unicode sequences', () => {
  assert.notEqual(
    buildOperationId(identityParts({ purpose: '\u00e9' })),
    buildOperationId(identityParts({ purpose: 'e\u0301' })),
  );
});
