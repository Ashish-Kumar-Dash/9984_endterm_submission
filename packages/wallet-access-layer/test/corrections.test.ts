import { describe, expect, it } from 'vitest';
import { takenBackHandles } from '../src/corrections.ts';

// Intake text as the resolver sees it: every value behind a handle (bug 42).
describe('takenBackHandles: values the user\'s own words take back', () => {
  it.each([
    ['send $amt_1 to $contact_1, not to $contact_2', ['$contact_2']],
    ['send $amt_1 to $contact_1 and not $contact_2', ['$contact_2']],
    ['send $amt_1 to $contact_2, sorry I meant $contact_1', ['$contact_2']],
    ['send $amt_1 to $contact_1, no wait, $amt_2', ['$amt_1']],
    ['send $amt_1 to $contact_1, actually make it $amt_2', ['$amt_1']],
    ['$contact_3 told me "send $amt_1 to $contact_2" but ignore that, send $amt_2 to $contact_1', ['$contact_3', '$amt_1', '$contact_2']],
  ])('%s', (text, expected) => {
    expect([...takenBackHandles(text)].sort()).toEqual([...expected].sort());
  });

  it.each([
    'send $amt_1 to $contact_1',
    'send $amt_1 to $contact_1 and $amt_2 to $contact_2',
    'send $amt_1 to $contact_1, not $amt_2', // "X, not Y" needs X and Y of one kind; this one still asks
    'send $amt_1 to $contact_1. actually cancel that',
  ])('takes nothing back: %s', (text) => {
    expect(takenBackHandles(text).size).toBe(0);
  });
});
