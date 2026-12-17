/** Schemes that run script, or draw a page of the link's own making, when the link is followed. */
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "vbscript:"]);

/**
 * Whether a link must not reach an `href`. Parsed the way a browser parses one, which drops
 * leading spaces and embedded tabs and newlines, so ` javascript:` and `java\tscript:` count.
 * Every other scheme is fine, app links among them, and so is a value that is not an
 * absolute address: on its own it has no scheme to run.
 */
export function isUnsafeLink(value: string): boolean {
  let scheme: string;
  try {
    scheme = new URL(value).protocol;
  } catch {
    return false;
  }
  return UNSAFE_SCHEMES.has(scheme);
}
