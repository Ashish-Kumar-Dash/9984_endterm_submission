import { useState, type KeyboardEvent, type PointerEvent } from 'react';

/** A panel width the user drags, remembered per browser. */
export function useWidth(key: string, initial: number, min: number, max: number): [number, (w: number) => void] {
  const clamp = (w: number) => Math.round(Math.min(max, Math.max(min, w)));
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved) return clamp(saved);
    } catch { /* storage blocked: default */ }
    return initial;
  });
  const set = (w: number) => {
    const next = clamp(w);
    setWidth(next);
    try { localStorage.setItem(key, String(next)); } catch { /* not critical */ }
  };
  return [width, set];
}

/**
 * The drag handle on a panel's inner edge. `side` says which screen edge the panel sits against, so the width is the
 * pointer's distance from it. Arrow keys move it 16 px; double-click resets.
 */
export function Resizer({ side, value, onChange, initial, min, max, label }: {
  side: 'start' | 'end';
  value: number;
  onChange: (w: number) => void;
  initial: number;
  min: number;
  max: number;
  label: string;
}) {
  const widthAt = (x: number) => (side === 'start' ? x : window.innerWidth - x);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.style.cursor = 'col-resize';
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) onChange(widthAt(e.clientX));
  };
  const onPointerUp = () => { document.body.style.cursor = ''; };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Right arrow moves the divider right: wider for a left panel, narrower for a right one.
    const step = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
    if (!step) return;
    e.preventDefault();
    onChange(value + (side === 'start' ? step : -step));
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => onChange(initial)}
      onKeyDown={onKeyDown}
      className={`absolute top-0 z-20 hidden h-full w-1.5 cursor-col-resize touch-none transition-colors hover:bg-line focus-visible:bg-ink-3 active:bg-ink-3 lg:block ${side === 'start' ? '-right-[3px]' : '-left-[3px]'}`}
    />
  );
}
