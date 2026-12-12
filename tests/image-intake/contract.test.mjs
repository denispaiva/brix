import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveStatus,
  normalizeRequest,
  validateDriverModule,
  validateExtraction,
} from '../../packages/cli/image-intake/contract.mjs';

const region = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };

function extraction(overrides = {}) {
  return {
    method: 'ocr_local',
    textBlocks: [{ text: 'Code 42', state: 'observed', region }],
    visualFacts: [],
    fieldValues: {
      code: { value: '42', state: 'observed', region },
    },
    unprocessedRegions: [],
    warnings: [],
    coverage: {
      status: 'complete',
      truncated: false,
      timedOut: false,
      indeterminateFields: [],
    },
    metrics: { width: 1200, height: 800, durationMs: 12 },
    ...overrides,
  };
}

test('normalizeRequest normalizes purpose, fields and the default context stage', () => {
  assert.deepEqual(
    normalizeRequest({
      purpose: '  Revisar   error ',
      fields: ['status', 'status', ' code '],
      contextStage: undefined,
    }),
    {
      purpose: 'Revisar error',
      fields: ['code', 'status'],
      contextStage: 'unknown',
    },
  );
});

test('normalizeRequest rejects an empty purpose, invalid fields and inferred stages', () => {
  assert.throws(() => normalizeRequest({ purpose: '   ' }), /purpose/);
  assert.throws(
    () => normalizeRequest({ purpose: 'read', fields: [''] }),
    /field/,
  );
  assert.throws(
    () => normalizeRequest({ purpose: 'read', contextStage: 'before' }),
    /contextStage/,
  );
});

test('validateDriverModule returns a complete cooperative driver declaration', () => {
  const driver = {
    id: 'consumer.ocr',
    version: '1.0.0',
    effects: { network: false, writes: false },
    formats: ['image/png', 'image/jpeg'],
    extract: async () => {},
  };

  assert.equal(validateDriverModule({ imageIntakeDriver: driver }), driver);
});

test('validateDriverModule rejects incomplete and malformed declarations', () => {
  assert.throws(() => validateDriverModule({}), /imageIntakeDriver/);
  assert.throws(
    () =>
      validateDriverModule({
        imageIntakeDriver: {
          id: 'consumer.ocr',
          version: '1.0.0',
          effects: { network: 'sometimes', writes: false },
          formats: ['image/png'],
          extract: async () => {},
        },
      }),
    /effects/,
  );
});

test('validateExtraction accepts the canonical extraction shape', () => {
  const value = extraction();
  assert.equal(validateExtraction(value, ['code']), value);
});

test('validateExtraction rejects missing fields and unknown observation states', () => {
  assert.throws(
    () => validateExtraction(extraction({ fieldValues: {} }), ['code']),
    /fieldValues\.code/,
  );
  assert.throws(
    () =>
      validateExtraction(
        extraction({
          textBlocks: [{ text: 'Code 42', state: 'trusted', region }],
        }),
        ['code'],
      ),
    /textBlocks\[0\]\.state/,
  );
});

test('deriveStatus distinguishes complete, partial and failed extraction', () => {
  assert.equal(deriveStatus(extraction(), ['code']), 'complete');

  assert.equal(
    deriveStatus(
      extraction({
        coverage: {
          status: 'partial',
          truncated: true,
          timedOut: false,
          indeterminateFields: [],
        },
      }),
      ['code'],
    ),
    'partial',
  );

  assert.equal(
    deriveStatus(
      extraction({
        textBlocks: [],
        fieldValues: {},
        coverage: {
          status: 'indeterminate',
          truncated: false,
          timedOut: true,
          indeterminateFields: [],
        },
      }),
      [],
    ),
    'failed',
  );
});

test('deriveStatus treats confirmed missing as complete and warnings as non-partial', () => {
  assert.equal(
    deriveStatus(
      extraction({
        textBlocks: [],
        fieldValues: { code: { value: null, state: 'missing', region: null } },
        warnings: ['low contrast'],
      }),
      ['code'],
    ),
    'complete',
  );
});

test('deriveStatus makes incomplete coverage and relevant omitted regions partial', () => {
  const cases = [
    {
      coverage: {
        status: 'partial',
        truncated: false,
        timedOut: false,
        indeterminateFields: [],
      },
    },
    {
      coverage: {
        status: 'complete',
        truncated: false,
        timedOut: true,
        indeterminateFields: [],
      },
    },
    {
      coverage: {
        status: 'complete',
        truncated: false,
        timedOut: false,
        indeterminateFields: ['code'],
      },
    },
    {
      unprocessedRegions: [{ reason: 'blur', relevant: true, region }],
    },
  ];

  for (const overrides of cases) {
    assert.equal(deriveStatus(extraction(overrides), ['code']), 'partial');
  }
});
