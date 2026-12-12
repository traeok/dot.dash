import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, normalize, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json)|image\/svg\+xml)/;

interface Entry {
  body: Uint8Array<ArrayBuffer>;
  gzip: Uint8Array<ArrayBuffer> | null;
  type: string;
}

/** Joins a request path onto a directory, refusing anything that climbs out of it. */
export function safeJoin(root: string, requestPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const full = normalize(join(root, decoded));
  return full === root || full.startsWith(root + sep) ? full : null;
}

function extension(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot).toLowerCase();
}

/**
 * Serves a directory of files, gzipped where it helps. With `cache`, files are
 * read once and kept in memory, which suits the fingerprinted build output.
 */
export class StaticFiles {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly root: string,
    private readonly options: { cache: boolean; allowed?: RegExp } = { cache: true },
  ) {}

  get available(): boolean {
    return existsSync(this.root);
  }

  private async load(path: string): Promise<Entry | null> {
    const known = this.entries.get(path);
    if (known) return known;
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    // Not file.stat(), which has nothing to say about files embedded in the macOS build.
    if (!(await stat(path)).isFile()) return null;
    const type = TYPES[extension(path)] ?? "application/octet-stream";
    const body = new Uint8Array(await file.arrayBuffer());
    const gzip =
      COMPRESSIBLE.test(type) && body.length > 1024 ? new Uint8Array(Bun.gzipSync(body)) : null;
    const entry = { body, gzip, type };
    if (this.options.cache) this.entries.set(path, entry);
    return entry;
  }

  async serve(requestPath: string, request: Request, immutable = false): Promise<Response | null> {
    if (this.options.allowed && !this.options.allowed.test(extension(requestPath))) return null;
    const path = safeJoin(this.root, requestPath);
    if (!path) return null;
    const entry = await this.load(path);
    if (!entry) return null;
    const gzip = entry.gzip && /\bgzip\b/.test(request.headers.get("accept-encoding") ?? "");
    const body = gzip && entry.gzip ? entry.gzip : entry.body;
    const headers = new Headers({
      "content-type": entry.type,
      "content-length": String(body.length),
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      vary: "accept-encoding",
    });
    if (gzip) headers.set("content-encoding", "gzip");
    return new Response(request.method === "HEAD" ? null : body, { headers });
  }
}
