import clsx from "clsx";
import type { Shape, Tone } from "../lib/status";

interface GlyphProps {
  shape: Shape | "busy";
  tone?: Tone;
  className?: string;
}

/** The status mark. Shape says the state and colour repeats it, so neither has to work alone. */
export function Glyph({ shape, tone = "idle", className }: GlyphProps) {
  return (
    <span
      aria-hidden="true"
      className={clsx("glyph", `glyph-${shape}`, `tone-${tone}`, className)}
    />
  );
}
