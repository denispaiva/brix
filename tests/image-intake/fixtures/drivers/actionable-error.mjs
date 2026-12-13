import { ImageIntakeDriverError } from '../../../../packages/cli/image-intake/errors.mjs';

export const imageIntakeDriver = {
  id: 'fixture.actionable-error',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract() {
    throw new ImageIntakeDriverError(
      'macos_vision_image_too_large',
      'untrusted private detail',
    );
  },
};
