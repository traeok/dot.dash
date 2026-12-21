import { busiestGpu } from "../../shared/gpu";
import type { ContainerInfo, SeriesHistory, SystemSample } from "../../shared/types";

/** Readings kept per container, as many as the server keeps. */
export const CONTAINER_HISTORY = 150;

export function append(list: number[], value: number, cap: number): number[] {
  const next = list.length >= cap ? list.slice(list.length - cap + 1) : list.slice();
  next.push(value);
  return next;
}

/** A machine's history with the readings of one `sys` event appended, each column capped. */
export function withSample(h: SeriesHistory, sample: SystemSample, cap: number): SeriesHistory {
  return {
    t: append(h.t, sample.t, cap),
    cpu: append(h.cpu, sample.cpu, cap),
    mem: append(h.mem, sample.memTotal > 0 ? (sample.memUsed / sample.memTotal) * 100 : 0, cap),
    netRx: append(h.netRx, sample.netRx, cap),
    netTx: append(h.netTx, sample.netTx, cap),
    diskRead: append(h.diskRead, sample.diskRead, cap),
    diskWrite: append(h.diskWrite, sample.diskWrite, cap),
    gpu: append(h.gpu, busiestGpu(sample.gpus)?.usage ?? 0, cap),
  };
}

/**
 * The containers of a `ctr` event, which carry the latest reading only, each with the
 * history kept so far for it and that reading appended. A container not seen before
 * starts its history here.
 */
export function withHistory(
  previous: readonly ContainerInfo[],
  latest: readonly ContainerInfo[],
): ContainerInfo[] {
  const known = new Map(previous.map((c) => [c.id, c]));
  return latest.map((container): ContainerInfo => {
    const before = known.get(container.id);
    const cpuHistory = before?.cpuHistory ?? [];
    const memHistory = before?.memHistory ?? [];
    const netRxHistory = before?.netRxHistory ?? [];
    const netTxHistory = before?.netTxHistory ?? [];
    // Both or neither, so a reading sits at the same index in the two.
    const { netRx, netTx } = container;
    const net = netRx !== null && netTx !== null;
    return {
      ...container,
      cpuHistory:
        container.cpu === null ? cpuHistory : append(cpuHistory, container.cpu, CONTAINER_HISTORY),
      memHistory:
        container.mem === null ? memHistory : append(memHistory, container.mem, CONTAINER_HISTORY),
      netRxHistory: net ? append(netRxHistory, netRx, CONTAINER_HISTORY) : netRxHistory,
      netTxHistory: net ? append(netTxHistory, netTx, CONTAINER_HISTORY) : netTxHistory,
    };
  });
}
