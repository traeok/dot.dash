import { localPoint } from "@visx/event";
import { type KeyboardEvent, type PointerEvent, useState } from "react";

type Scrub = { by: "pointer"; x: number } | { by: "keys"; back: number } | null;

/**
 * Crosshair state shared by the time charts. The pointer is remembered as a
 * pixel position and the keyboard as "steps back from now", so the crosshair
 * stays put while new samples slide the series underneath it.
 */
export function useScrub(count: number) {
  const [scrub, setScrub] = useState<Scrub>(null);

  const handlers = {
    onPointerMove(event: PointerEvent<Element>) {
      const point = localPoint(event);
      if (point) setScrub({ by: "pointer", x: point.x });
    },
    onPointerLeave() {
      setScrub((current) => (current?.by === "pointer" ? null : current));
    },
    onPointerUp(event: PointerEvent<Element>) {
      if (event.pointerType !== "mouse") setScrub(null);
    },
    onKeyDown(event: KeyboardEvent<Element>) {
      const back = scrub?.by === "keys" ? scrub.back : -1;
      const step = event.shiftKey ? 10 : 1;
      let next: number | null = null;
      if (event.key === "ArrowLeft") next = Math.min(count - 1, back + step);
      else if (event.key === "ArrowRight") next = Math.max(0, back - step);
      else if (event.key === "Home") next = count - 1;
      else if (event.key === "End") next = 0;
      else if (event.key === "Escape") {
        setScrub(null);
        return;
      }
      if (next === null) return;
      event.preventDefault();
      setScrub({ by: "keys", back: Math.max(0, next) });
    },
    onBlur() {
      setScrub(null);
    },
  };

  return { scrub, handlers };
}

/** Resolves the crosshair to an index into the plotted points. */
export function scrubIndex(
  scrub: ReturnType<typeof useScrub>["scrub"],
  count: number,
  nearestToX: (x: number) => number,
): number | null {
  if (!scrub || count === 0) return null;
  if (scrub.by === "keys") return Math.max(0, count - 1 - scrub.back);
  const index = nearestToX(scrub.x);
  return index < 0 ? null : index;
}
