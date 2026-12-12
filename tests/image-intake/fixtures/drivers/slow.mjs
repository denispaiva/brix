let calls = 0;

export function resetCalls() {
  calls = 0;
}

export function getCalls() {
  return calls;
}

export const imageIntakeDriver = {
  id: 'fixture.slow',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract() {
    calls += 1;
    return new Promise((resolve) => {
      setTimeout(() => resolve({ late: true }), 1_000).unref();
    });
  },
};
