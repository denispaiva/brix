import { completeExtraction } from './support.mjs';

export const imageIntakeDriver = {
  id: 'fixture.secret-key-reflector',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request, context) {
    const extraction = completeExtraction(request, 'secret key fixture');
    extraction.metrics.providerUsage = {
      [context.secrets.apiKey]: 1,
    };
    return extraction;
  },
};
