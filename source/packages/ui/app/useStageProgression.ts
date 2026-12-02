import { useEffect, useRef, useState } from 'react';
import {
  frontierOf,
  stageStatuses,
  STAGES,
  statusesEqual,
  stepStageStatuses,
  type StageKey,
  type StageStatus,
} from './pipeline.ts';

const STEP_MS = 140;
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
  if (!turn.running && turn.events.length > 0) return target;
  if (turn.running && turn.events.length <= 2 && !statusesEqual(target, INITIAL_RUNNING_STATUSES)) {
    return INITIAL_RUNNING_STATUSES;
  }
  return target;
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Steps live pipeline stage updates one stage at a time when multiple synchronous stages complete within one poll,
 * while applying single-stage transitions immediately with zero lag.
 */
export function useStageProgression(turn: TurnLike): {
  statuses: Record<StageKey, StageStatus>;
  catchingUp: boolean;
} {
  const target = turn ? stageStatuses(turn.events, turn.view?.state ?? null, turn.running) : IDLE_STATUSES;
  const targetRef = useRef(target);
  targetRef.current = target;
  const turnId = turn?.id ?? null;

  const [state, setState] = useState<{
    turnId: string | null;
    shown: Record<StageKey, StageStatus>;
    stepping: boolean;
  }>(() => ({
    turnId,
    shown: initialShownFor(turn, target),
    stepping: false,
  }));

  const sameTurn = state.turnId === turnId;
  const baseShown = sameTurn ? state.shown : initialShownFor(turn, target);
  const baseStepping = sameTurn ? state.stepping : false;

  const reduced = prefersReducedMotion();
  const needsStep = !reduced && !baseStepping && frontierOf(target) > frontierOf(baseShown) + 1;
  const effectiveShown = !baseStepping && !needsStep ? target : baseShown;
  const catchingUp = !statusesEqual(effectiveShown, target);

  useEffect(() => {
    if (state.turnId !== turnId) {
      const init = initialShownFor(turn, targetRef.current);
      const jump = !prefersReducedMotion() && frontierOf(targetRef.current) > frontierOf(init) + 1;
      setState({ turnId, shown: init, stepping: jump });
      return;
    }
    if (!state.stepping) {
      if (needsStep) {
        setState((cur) => (cur.turnId === turnId ? { ...cur, stepping: true } : cur));
      } else if (!statusesEqual(state.shown, target)) {
        setState((cur) => (cur.turnId === turnId ? { ...cur, shown: target } : cur));
      }
    }
  }, [turnId, state.turnId, state.stepping, state.shown, needsStep, target, turn]);

  useEffect(() => {
    if (!catchingUp) return;
    if (prefersReducedMotion()) {
      setState({ turnId, shown: targetRef.current, stepping: false });
      return;
    }
    const id = setInterval(() => {
      setState((cur) => {
        if (cur.turnId !== turnId) return cur;
        const latest = targetRef.current;
        const next = stepStageStatuses(cur.shown, latest);
        const done = statusesEqual(next, latest);
        return { turnId, shown: next, stepping: !done };
      });
    }, STEP_MS);
    return () => clearInterval(id);
  }, [turnId, catchingUp]);

  return { statuses: effectiveShown, catchingUp };
}
