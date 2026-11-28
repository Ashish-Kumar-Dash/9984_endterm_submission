import { useEffect, useState } from 'react';
import {
  stageStatuses,
  STAGES,
  statusesEqual,
  stepStageStatuses,
  type StageKey,
  type StageStatus,
} from './pipeline.ts';

const STEP_MS = 160;
const IDLE_STATUSES = Object.fromEntries(STAGES.map((s) => [s.key, 'idle'])) as Record<StageKey, StageStatus>;
const INITIAL_RUNNING_STATUSES = stageStatuses([], null, true);

type TurnLike = {
  id: string;
  events: readonly { event: string; data: Record<string, unknown> }[];
  view: { state?: string | null } | null;
  running: boolean;
} | null;

function initialShownFor(turn: TurnLike, target: Record<StageKey, StageStatus>): Record<StageKey, StageStatus> {
  if (!turn) return IDLE_STATUSES;
  if (turn.running && turn.events.length <= 2 && !statusesEqual(target, INITIAL_RUNNING_STATUSES)) {
    return INITIAL_RUNNING_STATUSES;
  }
  return target;
}

/**
 * Steps live pipeline stage updates one stage at a time so synchronous stages completed within a single poll
 * still animate in transaction order (`Sanitise → Understand → Policy → Build → Verify → Your approval → Sign → On chain`).
 */
export function useStageProgression(turn: TurnLike): {
  statuses: Record<StageKey, StageStatus>;
  catchingUp: boolean;
} {
  const target = turn ? stageStatuses(turn.events, turn.view?.state ?? null, turn.running) : IDLE_STATUSES;
  const turnId = turn?.id ?? null;

  const [state, setState] = useState<{ turnId: string | null; shown: Record<StageKey, StageStatus> }>(() => ({
    turnId,
    shown: initialShownFor(turn, target),
  }));

  const effectiveShown = state.turnId === turnId ? state.shown : initialShownFor(turn, target);
  const catchingUp = !statusesEqual(effectiveShown, target);

  useEffect(() => {
    if (state.turnId !== turnId) {
      setState({ turnId, shown: initialShownFor(turn, target) });
      return;
    }
    if (!catchingUp) return;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const t = setTimeout(() => {
      setState((cur) => {
        if (cur.turnId !== turnId) return cur;
        return {
          turnId,
          shown: reduced ? target : stepStageStatuses(cur.shown, target),
        };
      });
    }, reduced ? 0 : STEP_MS);
    return () => clearTimeout(t);
  }, [turnId, catchingUp, state.turnId, target, turn]);

  return { statuses: effectiveShown, catchingUp };
}

