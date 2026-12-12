const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

function trim(value: number): string {
  if (value >= 100) return Math.round(value).toString();
  return (Math.round(value * 10) / 10).toString();
}

/** Splits a byte count into a short number and its unit: 1536 becomes ["1.5", "KB"]. */
export function splitBytes(bytes: number): [value: string, unit: string] {
  if (!Number.isFinite(bytes) || bytes <= 0) return ["0", "B"];
  const exponent = Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  let value = bytes / 1024 ** exponent;
  let unit = exponent;
  // 1023.9 MB reads better as 1 GB.
  if (Math.round(value) >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return [trim(value), BYTE_UNITS[unit] as string];
}

export function bytes(n: number): string {
  const [value, unit] = splitBytes(n);
  return `${value} ${unit}`;
}

export function rate(n: number): string {
  return `${bytes(n)}/s`;
}

/** Percentages under ten keep one decimal so small values do not all read as zero. */
export function percent(n: number): string {
  if (!Number.isFinite(n)) return "0%";
  return n < 10 ? `${(Math.round(n * 10) / 10).toString()}%` : `${Math.round(n)}%`;
}

/** The two largest units of a duration: "41d 7h", "3h 12m", "45s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

/** Just the largest unit, for tight spots: "41d", "3h", "12m". */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 86_400) return `${Math.floor(s / 86_400)}d`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

const clockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function clock(t: number): string {
  return clockFormat.format(t);
}

export function rangeLabel(ms: number): string {
  if (ms >= 3_600_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 60_000)}m`;
}

export function rangeWords(ms: number): string {
  if (ms >= 3_600_000) {
    const hours = Math.round(ms / 3_600_000);
    return hours === 1 ? "hour" : `${hours} hours`;
  }
  return `${Math.round(ms / 60_000)} minutes`;
}

/** "jellyfin/jellyfin:10.11" becomes "jellyfin:10.11"; registry and namespace are noise in a list. */
export function shortImage(image: string): string {
  const last = image.split("/").pop() ?? image;
  return last.replace(/@sha256:.*$/, "");
}
