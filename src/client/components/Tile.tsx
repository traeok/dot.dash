import clsx from "clsx";
import type { CSSProperties, ReactNode } from "react";
import type { TileSpec } from "../../shared/types";
import { SMALL_SPANS } from "../lib/layout";

export type Skin = "garnet" | "lagoon" | "cobalt" | "brass" | "amethyst";

interface TileProps {
  spec: TileSpec;
  label: string;
  skin?: Skin;
  /** On a phone, grow with the content instead of scrolling inside. */
  grow?: boolean;
  /** Position in the load-in stagger. */
  order?: number;
  children: ReactNode;
}

/** One cell of the grid. Placement comes in as CSS variables so the breakpoints can override it. */
export function Tile({ spec, label, skin, grow, order = 0, children }: TileProps) {
  const small = SMALL_SPANS[spec.type];
  const style = {
    "--col": spec.col,
    "--row": spec.row,
    "--w": spec.w,
    "--h": spec.h,
    "--mw": small.mw,
    "--mh": small.mh,
    "--sw": small.sw,
    "--sh": small.sh,
    animationDelay: `${Math.min(order, 6) * 45}ms`,
  } as CSSProperties;
  return (
    <section
      aria-label={label}
      className={clsx("tile enter", skin && `skin skin-${skin}`, grow && "tile-grow")}
      style={style}
    >
      {children}
    </section>
  );
}
