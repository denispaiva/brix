export function completeExtraction(request, text = 'fixture output') {
  return {
    method: 'fixture',
    textBlocks: [{ text, state: 'observed', region: null }],
    visualFacts: [],
    fieldValues: Object.fromEntries(
      request.fields.map((field) => [
        field,
        { value: `value:${field}`, state: 'observed', region: null },
      ]),
    ),
    unprocessedRegions: [],
    warnings: [],
    coverage: {
      status: 'complete',
      truncated: false,
      timedOut: false,
      indeterminateFields: [],
    },
    metrics: {
      width: 1,
      height: 1,
      bytesProcessed: request.bytes.length,
      durationMs: 1,
    },
  };
}
