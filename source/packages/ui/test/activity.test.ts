import { describe, expect, it } from 'vitest';
import { activityOf } from '../app/pipeline.ts';

const turn = (running: boolean, view: unknown) => ({ id: 'x', segments: [], events: [], view, running, error: null }) as unknown as Parameters<typeof activityOf>[0];

describe('centre loader', () => {
  it('says what is happening at every in-progress step, and nothing when idle', () => {
    expect(activityOf(turn(true, null))).toBe('Working through the pipeline…');
    expect(activityOf(turn(true, { state: 'AWAITING_CONFIRM' }))).toBe('Sending to your wallet…');
    expect(activityOf(turn(true, { state: 'SENT_TO_WALLET', sign_request: {} }))).toMatch(/^Waiting for your signature/);
    expect(activityOf(turn(true, { state: 'SENT_TO_WALLET' }))).toBe('Sent. Waiting for it to be mined…');
    expect(activityOf(turn(false, { state: 'AWAITING_CONFIRM' }))).toBeNull();
    expect(activityOf(undefined)).toBeNull();
  });
});
