import type { GpuReading } from "./types";

/** The GPU doing the most, the first of them on a tie. Null when there is none. */
export function busiestGpu(gpus: readonly GpuReading[]): GpuReading | null {
  let busiest: GpuReading | null = null;
  for (const gpu of gpus) if (!busiest || gpu.usage > busiest.usage) busiest = gpu;
  return busiest;
}
