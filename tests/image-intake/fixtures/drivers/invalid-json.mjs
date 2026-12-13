import { completeExtraction } from './support.mjs';

export const imageIntakeDriver = {
  id: 'fixture.invalid-json',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request) {
    const extraction = completeExtraction(request, 'invalid JSON fixture');
    extraction.metrics.providerUsage = { tokens: 1n };
    return extraction;
  },
};
