const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Reads "30s", "5m", "1h" or a bare number of seconds, and returns milliseconds. */
export function parseDuration(value: string | number): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value * 1000 : null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(value);
  if (!match) return null;
  const ms = Number(match[1]) * (UNITS[match[2] ?? "s"] ?? 1000);
  return ms > 0 ? ms : null;
}

/** Shell-style matching with `*` and `?`, anchored at both ends. */
export function globToRegExp(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

/** Appends to a history array and drops the oldest entries past `cap`. */
export function pushCapped<T>(list: T[], value: T, cap: number): void {
  list.push(value);
  if (list.length > cap) list.splice(0, list.length - cap);
}

/** Runs `fn` over `items` with at most `limit` in flight; results keep their order. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Unknown error";
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "item"
  );
}

type Level = "info" | "warn" | "error";

export function log(level: Level, message: string, detail?: unknown): void {
  const stamp = new Date().toISOString();
  const suffix = detail === undefined ? "" : ` ${errorMessage(detail)}`;
  const line = `${stamp} ${level.padEnd(5)} ${message}${suffix}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/**
 * Calls `fn` every `ms`, never overlapping: the next run is scheduled only
 * after the previous one settles. Returns a function that stops the loop.
 */
export function every(ms: number, fn: () => Promise<void> | void, immediate = true): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    if (stopped) return;
    const started = Date.now();
    try {
      await fn();
    } catch (error) {
      log("warn", "periodic task failed:", error);
    }
    if (stopped) return;
    // Clamped, so a clock set back during the run cannot hold the next one up until it catches up.
    timer = setTimeout(run, Math.min(ms, Math.max(0, ms - (Date.now() - started))));
  };
  timer = setTimeout(run, immediate ? 0 : ms);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
