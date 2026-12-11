import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react';

const KEY_STEP = 16;

// Drag/keyboard-resizable panel width persisted in localStorage.
// `edge` is the side the panel sits on: a 'left' panel grows when its handle moves right.
export function useResizable(storageKey: string, initial: number, min: number, max: number, edge: 'left' | 'right') {
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(storageKey));
    return clamp(Number.isFinite(saved) && saved > 0 ? saved : initial);
  });
  const drag = useRef<{ x: number; width: number } | null>(null);
  const sign = edge === 'left' ? 1 : -1;

  useEffect(() => {
    localStorage.setItem(storageKey, String(width));
  }, [storageKey, width]);

  const props = {
    role: 'separator' as const,
    'aria-orientation': 'vertical' as const,
    'aria-valuenow': width,
    'aria-valuemin': min,
    'aria-valuemax': max,
    tabIndex: 0,
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX, width };
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      if (drag.current) {
        setWidth(clamp(drag.current.width + sign * (event.clientX - drag.current.x)));
      }
    },
    onPointerUp: () => {
      drag.current = null;
    },
    onDoubleClick: () => setWidth(clamp(initial)),
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP;
        setWidth((current) => clamp(current + sign * delta));
      }
    },
  };

  return { width, props };
}
