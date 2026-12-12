export interface Point {
  t: number;
  v: number;
}

/** Index of the first timestamp at or after `from`, by binary search. */
export function firstAtOrAfter(t: readonly number[], from: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((t[mid] as number) < from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Largest-triangle-three-buckets downsampling: keeps at most `limit` points,
 * choosing in each bucket the one that preserves the shape, so spikes survive.
 */
export function downsample(
  t: readonly number[],
  v: readonly number[],
  start: number,
  limit: number,
): Point[] {
  const length = t.length - start;
  if (length <= 0) return [];
  if (limit < 3 || length <= limit) {
    const out = new Array<Point>(length);
    for (let i = 0; i < length; i++)
      out[i] = { t: t[start + i] as number, v: v[start + i] as number };
    return out;
  }

  const out: Point[] = [{ t: t[start] as number, v: v[start] as number }];
  const size = (length - 2) / (limit - 2);
  let anchor = 0;

  for (let bucket = 0; bucket < limit - 2; bucket++) {
    const from = Math.floor(bucket * size) + 1;
    const to = Math.floor((bucket + 1) * size) + 1;
    const nextFrom = to;
    const nextTo = Math.min(length, Math.floor((bucket + 2) * size) + 1);

    let avgT = 0;
    let avgV = 0;
    for (let i = nextFrom; i < nextTo; i++) {
      avgT += t[start + i] as number;
      avgV += v[start + i] as number;
    }
    const count = Math.max(1, nextTo - nextFrom);
    avgT /= count;
    avgV /= count;

    const at = t[start + anchor] as number;
    const av = v[start + anchor] as number;
    let best = from;
    let bestArea = -1;
    for (let i = from; i < to; i++) {
      const area = Math.abs(
        (at - avgT) * ((v[start + i] as number) - av) -
          (at - (t[start + i] as number)) * (avgV - av),
      );
      if (area > bestArea) {
        bestArea = area;
        best = i;
      }
    }
    out.push({ t: t[start + best] as number, v: v[start + best] as number });
    anchor = best;
  }

  out.push({ t: t[t.length - 1] as number, v: v[v.length - 1] as number });
  return out;
}

export function summarize(
  values: readonly number[],
  start = 0,
): { min: number; max: number; avg: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let i = start; i < values.length; i++) {
    const value = values[i] as number;
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
  }
  const count = values.length - start;
  if (count <= 0) return { min: 0, max: 0, avg: 0 };
  return { min, max, avg: sum / count };
}

/** The first of 25, 50, 75 or 100 that leaves a peak some air, for the top of a percent axis. */
export function percentCeiling(peak: number): number {
  return [25, 50, 75, 100].find((step) => peak <= step * 0.86) ?? 100;
}

/** Rounds up to 1, 2 or 5 times a power of 1024-friendly steps, so a byte axis ends on a clean number. */
export function niceByteCeiling(value: number, floor: number): number {
  const target = Math.max(value, floor);
  const unit = 1024 ** Math.floor(Math.log(target) / Math.log(1024));
  for (const step of [1, 2, 5, 10, 20, 50, 100, 200, 500]) {
    if (step * unit >= target) return step * unit;
  }
  return 1024 * unit;
}

/** Index of the point whose time is nearest to `time`. */
export function nearest(points: readonly Point[], time: number): number {
  if (points.length === 0) return -1;
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if ((points[mid] as Point).t < time) lo = mid;
    else hi = mid;
  }
  return time - (points[lo] as Point).t <= (points[hi] as Point).t - time ? lo : hi;
}
