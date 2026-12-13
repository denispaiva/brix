import { ImageIntakeError } from '../../../../packages/cli/image-intake/errors.mjs';

export const imageIntakeDriver = {
  id: 'fixture.error-with-secret',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request, context) {
    throw new ImageIntakeError(
      'provider_failure',
      `provider failed with ${context.secrets.apiKey}`,
    );
  },
};
