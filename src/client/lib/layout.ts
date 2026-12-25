import type { TileSpec, TileType } from "../../shared/types";

/**
 * The designed desktop arrangement on the 12 by 8 grid. On a machine with a GPU, the GPU
 * tile takes the right half of the CPU tile's place.
 */
export function defaultLayout(hasServices: boolean, hasGpu: boolean): TileSpec[] {
  const cpu: TileSpec[] = hasGpu
    ? [
        { type: "cpu", col: 1, row: 1, w: 2, h: 3 },
        { type: "gpu", col: 3, row: 1, w: 2, h: 3 },
      ]
    : [{ type: "cpu", col: 1, row: 1, w: 4, h: 3 }];
  return [
    ...cpu,
    { type: "memory", col: 5, row: 1, w: 3, h: 3 },
    { type: "network", col: 8, row: 1, w: 3, h: 3 },
    { type: "host", col: 11, row: 1, w: 2, h: 1 },
    { type: "storage", col: 11, row: 2, w: 2, h: 2 },
    { type: "containers", col: 1, row: 4, w: 8, h: 5 },
    { type: hasServices ? "services" : "busiest", col: 9, row: 4, w: 4, h: 5 },
  ];
}

/** Spans on the 6-column tablet grid (m) and the 2-column phone grid (s). */
export const SMALL_SPANS: Record<TileType, { mw: number; mh: number; sw: number; sh: number }> = {
  cpu: { mw: 3, mh: 3, sw: 2, sh: 3 },
  gpu: { mw: 3, mh: 3, sw: 2, sh: 3 },
  memory: { mw: 3, mh: 3, sw: 2, sh: 3 },
  network: { mw: 3, mh: 3, sw: 2, sh: 3 },
  host: { mw: 3, mh: 1, sw: 2, sh: 1 },
  storage: { mw: 3, mh: 2, sw: 2, sh: 2 },
  containers: { mw: 6, mh: 6, sw: 2, sh: 6 },
  services: { mw: 6, mh: 5, sw: 2, sh: 5 },
  busiest: { mw: 6, mh: 5, sw: 2, sh: 5 },
};

/** Rows the grid needs: eight, or more if a custom layout reaches further down. */
export function rowsFor(layout: TileSpec[]): number {
  return layout.reduce((rows, tile) => Math.max(rows, (tile.row ?? 1) + tile.h - 1), 8);
}
