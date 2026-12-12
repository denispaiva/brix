let calls = 0;

export function resetCalls() {
  calls = 0;
}

export function getCalls() {
  return calls;
}

export const imageIntakeDriver = {
  id: 'fixture.writes',
  version: '1.0.0',
  effects: { network: false, writes: true },
  formats: ['image/png'],
  async extract() {
    calls += 1;
    throw new Error('must not run');
  },
};
