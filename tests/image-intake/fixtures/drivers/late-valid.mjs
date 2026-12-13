import { completeExtraction } from './support.mjs';

let calls = 0;

export function resetCalls() {
  calls = 0;
}

export function getCalls() {
  return calls;
}

export const imageIntakeDriver = {
  id: 'fixture.late-valid',
  version: '1.0.0',
  effects: { network: false, writes: false },
  formats: ['image/png'],
  async extract(request) {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 60));
    return completeExtraction(request, 'late but valid');
  },
};
