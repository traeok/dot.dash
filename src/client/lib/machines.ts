import type { ContainerInfo, FsUsage, MachineState } from "../../shared/types";
import { firstAtOrAfter, summarize } from "./series";
import { containerStatus } from "./status";

/** Stands for every machine at once where a machine id is expected. No real id can contain a *. */
export const ALL_MACHINES = "*";

/**
 * What to show once the machines are known: the earlier choice while it still
 * exists, otherwise all of them together, or the only one there is.
 */
export function resolveView(ids: readonly string[], chosen: string | null): string | null {
  if (chosen !== null && ids.includes(chosen)) return chosen;
  return ids.length > 1 ? ALL_MACHINES : (ids[0] ?? null);
}

export interface Peaks {
  cpu: number;
  netRx: number;
  netTx: number;
}

/** The highest readings on any machine since `from`, so charts side by side can share a scale. */
export function sharedPeaks(machines: readonly MachineState[], from: number): Peaks {
  const peaks: Peaks = { cpu: 0, netRx: 0, netTx: 0 };
  for (const { history } of machines) {
    const start = firstAtOrAfter(history.t, from);
    for (const key of ["cpu", "netRx", "netTx"] as const) {
      peaks[key] = Math.max(peaks[key], summarize(history[key], start).max);
    }
  }
  return peaks;
}

export const diskShare = (disk: FsUsage) => (disk.total > 0 ? (disk.used / disk.total) * 100 : 0);

/** The disk closest to running out, which is the one worth a line when there is only room for one. */
export function fullestDisk(fs: readonly FsUsage[]): FsUsage | null {
  return fs.reduce<FsUsage | null>(
    (fullest, disk) => (fullest && diskShare(fullest) >= diskShare(disk) ? fullest : disk),
    null,
  );
}

export function troubled(containers: readonly ContainerInfo[]): ContainerInfo[] {
  return containers.filter((c) => containerStatus(c).attention);
}
