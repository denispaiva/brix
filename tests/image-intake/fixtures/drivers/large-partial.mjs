import { completeExtraction } from './support.mjs';

export const imageIntakeDriver = {
  id: 'fixture.large-partial',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request) {
    const extraction = completeExtraction(request, 'x'.repeat(1024 * 1024));
    extraction.coverage = {
      status: 'partial',
      truncated: true,
      timedOut: false,
      indeterminateFields: [],
    };
    return extraction;
  },
};
