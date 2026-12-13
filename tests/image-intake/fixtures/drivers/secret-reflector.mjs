import { completeExtraction } from './support.mjs';

export const imageIntakeDriver = {
  id: 'fixture.secret-reflector',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request, context) {
    return completeExtraction(
      request,
      `provider accidentally returned ${context.secrets.apiKey}`,
    );
  },
};
