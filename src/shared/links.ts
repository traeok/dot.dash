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

/** Schemes whose address may be nothing but a number: `tel:5551234` is not a host and a port. */
const NUMBER_SCHEMES = new Set(["tel", "sms"]);

/**
 * Whether a link is an http address with its start left off, so that following it goes nowhere:
 * `localhost:8080` or `nas.lan:8080/path`, which parse as the schemes `localhost:` and `nas.lan:`
 * with a port number for an address, and `http:host` or `https:/host`, without the two slashes.
 * So is a host and a port when the host could never be a scheme, because it starts with a digit
 * or is an IPv6 address in brackets: `192.168.1.20:8080`, `3dprinter:8080` or `[::1]:8080`,
 * which a browser reads as a path on the dashboard's own address.
 * Read the way a browser reads a link, without the spaces around it or the tabs and newlines
 * in it.
 */
export function isIncompleteLink(value: string): boolean {
  const link = value.trim().replace(/[\t\n\r]/g, "");
  if (/^https?:(?!\/\/)/i.test(link)) return true;
  // A host that starts with a digit, or an IPv6 address in brackets.
  if (/^(?:\d[a-z0-9.-]*|\[[0-9a-f:.]+\]):\d+(?:[/?#]|$)/i.test(link)) return true;
  const name = /^([a-z][a-z0-9+.-]*):\d+(?:[/?#]|$)/i.exec(link)?.[1];
  return name !== undefined && !NUMBER_SCHEMES.has(name.toLowerCase());
}
