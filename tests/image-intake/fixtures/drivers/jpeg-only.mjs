export const imageIntakeDriver = {
  id: 'fixture.jpeg-only',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/jpeg'],
  async extract() {
    throw new Error('must not run');
  },
};
