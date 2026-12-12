import { completeExtraction } from './support.mjs';

let calls = 0;
let lastContext = null;

export function resetCalls() {
  calls = 0;
  lastContext = null;
}

export function getCalls() {
  return calls;
}

export function getLastContext() {
  return lastContext;
}

export const imageIntakeDriver = {
  id: 'fixture.network',
  version: '1.0.0',
  effects: { network: true, writes: false },
  formats: ['image/png'],
  async extract(request, context) {
    calls += 1;
    lastContext = context;
    return completeExtraction(request, 'network fixture');
  },
};
