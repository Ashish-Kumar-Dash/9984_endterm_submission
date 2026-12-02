/**
 * Condition Definitions & Dispatch (§PHASE 2A.4).
 *
 * Implements Conditions A through E:
 * A: Keyed endpoint (one key per user, stable IP).
 * B: Keyless, stable IP.
 * C: Keyless over Tor (IP drawn from exit pool per session).
 * D: Role-split (reads, verification and broadcast go to distinct observers).
 * E: D + Decoy-padded reads (k=8) with a new decoy cohort per session + Jitter (the gateway before e7a9c7a).
 * E2: D + Decoy-padded reads (k=8) with one sticky cohort per account, reused in every session + Jitter (the gateway now).
 * E2L: E2 with a 2,000-sender decoy pool, so users' cohorts (almost) never share a decoy: a sensitivity run.
 */

import type { ConditionConfig, ConditionId } from './types.ts';

export const CONDITIONS: Record<ConditionId, ConditionConfig> = {
  A: {
    id: 'A',
    name: 'Keyed + Stable IP',
    description: 'Baseline commercial setup: 1 API key per user, direct stable home IP',
    useApiKey: true,
    useTor: false,
    roleSplit: false,
    decoyK: 0,
    useJitter: false,
  },
  B: {
    id: 'B',
    name: 'Keyless + Stable IP',
    description: 'Public RPC: no API keys, but user queries from stable home IP',
    useApiKey: false,
    useTor: false,
    roleSplit: false,
    decoyK: 0,
    useJitter: false,
  },
  C: {
    id: 'C',
    name: 'Keyless + Tor',
    description: 'Keyless queries routed through Tor circuits (session-rotated exit IP)',
    useApiKey: false,
    useTor: true,
    roleSplit: false,
    decoyK: 0,
    useJitter: false,
  },
  D: {
    id: 'D',
    name: 'Role-Split + Tor',
    description: 'Separates endpoints for Read, Verify, and Broadcast over Tor',
    useApiKey: false,
    useTor: true,
    roleSplit: true,
    decoyK: 0,
    useJitter: false,
  },
  E: {
    id: 'E',
    name: 'Role-Split + per-session decoys + Jitter',
    description: 'D + Decoy-padded reads (k=8), a new 7-decoy cohort drawn each session (previous gateway) + Jitter delay',
    useApiKey: false,
    useTor: true,
    roleSplit: true,
    decoyK: 8,
    decoyCohort: 'per-session',
    decoyPoolSize: 100,
    useJitter: true,
  },
  E2: {
    id: 'E2',
    name: 'Role-Split + sticky decoy cohort + Jitter',
    description: 'D + Decoy-padded reads (k=8), one 7-decoy cohort per account reused in every session (current gateway) + Jitter delay',
    useApiKey: false,
    useTor: true,
    roleSplit: true,
    decoyK: 8,
    decoyCohort: 'per-account',
    decoyPoolSize: 100,
    useJitter: true,
  },
  E2L: {
    id: 'E2L',
    name: 'E2 with a 2,000-sender decoy pool',
    description: 'E2 drawn from 2,000 background senders instead of 100, so cohorts of different users rarely share a decoy',
    useApiKey: false,
    useTor: true,
    roleSplit: true,
    decoyK: 8,
    decoyCohort: 'per-account',
    decoyPoolSize: 2000,
    useJitter: true,
  },
};

// Synthetic Tor exit relay IP pool
export const TOR_EXIT_POOL = [
  '185.220.101.5',
  '185.220.101.6',
  '185.220.101.7',
  '185.220.101.8',
  '185.220.101.9',
  '185.220.101.10',
  '185.220.101.11',
  '185.220.101.12',
  '185.220.101.13',
  '185.220.101.14',
  '185.220.101.15',
  '185.220.101.16',
  '185.220.101.17',
  '185.220.101.18',
  '185.220.101.19',
  '185.220.101.20',
];

