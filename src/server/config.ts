import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { isIncompleteLink, isUnsafeLink } from "../shared/links";
import type { TileSpec } from "../shared/types";
import { parseDuration, slugify } from "./util";

/** Settings that come from the process environment rather than the config file. */
export interface Env {
  host: string;
  port: number;
  configPath: string;
  /** The file open alerts and undelivered notices are kept in between runs. */
  statePath: string;
  /** Where the host's root filesystem is mounted, or "" when running on the host itself. */
  hostRoot: string;
  /** Null when DOCKER_HOST is unset, which means looking for the socket where engines put it. */
  dockerHost: string | null;
  /** Enables the `/api/agent` endpoints another dot.dash can read this machine through. */
  agentToken: string | null;
  demo: boolean;
  staticDir: string;
  /** Believe Tailscale identity headers from any peer, not just a proxy on this machine. */
  trustProxy: boolean;
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  const truthy = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v);
  const configPath = resolve(env.DOTDASH_CONFIG ?? "config/dotdash.yaml");
  return {
    host: env.DOTDASH_HOST ?? "127.0.0.1",
    port: Number(env.DOTDASH_PORT ?? 7070),
    configPath,
    // Next to the config file unless told otherwise, which a read-only config directory needs.
    statePath: resolve(env.DOTDASH_STATE?.trim() || join(dirname(configPath), "alerts-state.json")),
    hostRoot: (env.DOTDASH_HOST_ROOT ?? "").replace(/\/+$/, ""),
    dockerHost: env.DOCKER_HOST?.trim() || null,
    agentToken: env.DOTDASH_AGENT_TOKEN?.trim() || null,
    demo: truthy(env.DOTDASH_DEMO),
    staticDir: resolve(env.DOTDASH_STATIC ?? defaultStaticDir()),
    trustProxy: truthy(env.DOTDASH_TRUST_PROXY),
  };
}

/** The interface sits beside the bundled server, and inside the single-file macOS build. */
function defaultStaticDir(): string {
  const bundled = join(import.meta.dir, "client");
  return existsSync(bundled) ? bundled : "dist/client";
}

const duration = (fallback: string, min: number, max: number) =>
  z
    .union([z.string(), z.number()])
    .default(fallback)
    .transform((value, ctx) => {
      const ms = parseDuration(value);
      if (ms === null) {
        ctx.addIssue({ code: "custom", message: `"${value}" is not a duration like 30s or 5m` });
        return z.NEVER;
      }
      return Math.min(max, Math.max(min, ms));
    });

const optionalText = z.string().trim().min(1).optional();

/**
 * A URL that is fetched or opened over HTTP. Plain `z.url()` takes anything with a scheme,
 * and `localhost:8080` has one: `localhost:`.
 */
const webUrl = z.url({ protocol: /^https?$/, error: "use an http:// or https:// address" });

/** The advice for a link that is not a whole address. */
const wholeAddress = "write the whole address, as in http://localhost:8080";

/**
 * An address that is only a link in the dashboard. Any scheme will do, bar those that run script.
 * `localhost:8080` has a scheme too, and is a link that goes nowhere: it is refused as a slip.
 * So is a value that is no address at all, such as `192.168.1.20:8080`, with the same advice.
 */
const linkUrl = z
  .url({
    // In place of Zod's "Invalid URL". A value that is not text keeps its own message.
    error: (issue) => (issue.code === "invalid_format" ? wholeAddress : undefined),
    // Stop there: the checks below would only say it again.
    abort: true,
  })
  .refine(
    (value) => !isUnsafeLink(value),
    "a link cannot be a javascript:, data: or vbscript: address",
  )
  // `javascript:1` reads like a host and a port as well. It has its message already.
  .refine((value) => isUnsafeLink(value) || !isIncompleteLink(value), wholeAddress);

const passes = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

const MachineSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i, "use letters, digits, - and _"),
  name: optionalText,
  /** Hostname used to link published ports. */
  host: optionalText,
  /** Address of another dot.dash to read this machine from. Leave out for the local machine. */
  url: webUrl.optional(),
  token: optionalText,
  /** Show only these mount points in the storage tile. */
  mounts: z.array(z.string()).optional(),
  /** `false` for no alerts about this machine, or which ones to send. On by default. */
  alerts: z
    .union([
      z.boolean(),
      z.strictObject({
        /** When the machine stops answering. Only means something for a machine with a url. */
        offline: z.boolean().optional(),
        /** When Docker stops answering, or a container fails. */
        containers: z.boolean().optional(),
        /** Container names to leave out, with * and ? wildcards. */
        mute: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
});

const ServiceSchema = z
  .strictObject({
    name: z.string().trim().min(1),
    /** Where a click goes, and what is checked unless `check` or `tcp` says otherwise. */
    url: linkUrl.optional(),
    check: webUrl.optional(),
    tcp: z
      .string()
      .regex(/^[^\s:]+:\d+$|^\[[0-9a-f:]+\]:\d+$/i, "use host:port")
      .optional(),
    method: z.enum(["GET", "HEAD"]).default("GET"),
    /** Accepted status codes: 200, "200-299" or "200,204,301-302". Defaults to anything under 400. */
    expect: z.union([z.string(), z.number()]).optional(),
    interval: duration("30s", 5_000, 3_600_000),
    timeout: duration("5s", 500, 60_000),
    /** Accept self-signed and otherwise invalid certificates. */
    insecure: z.boolean().default(false),
    group: optionalText,
    icon: optionalText,
    /** Set to false to leave this service out of alerts. */
    alerts: z.boolean().optional(),
  })
  .refine((s) => s.url || s.check || s.tcp, { message: "needs one of url, check or tcp" })
  // With neither `check` nor `tcp`, the url is what the HTTP check fetches. A value that is
  // no URL at all has its own message already.
  .refine((s) => s.check || s.tcp || !passes(z.url(), s.url) || passes(webUrl, s.url), {
    path: ["url"],
    message:
      "an address that is checked has to be http:// or https://; use one, or set check or tcp",
  });

const OverrideSchema = z.strictObject({
  name: optionalText,
  url: linkUrl.optional(),
  icon: optionalText,
  group: optionalText,
  hide: z.boolean().optional(),
  /** Set to false to leave this container out of alerts. */
  alerts: z.boolean().optional(),
});

const TILE_TYPES = [
  "cpu",
  "gpu",
  "memory",
  "network",
  "storage",
  "host",
  "containers",
  "services",
  "busiest",
] as const;

const TileSchema = z.strictObject({
  type: z.enum(TILE_TYPES),
  col: z.int().min(1).max(12).optional(),
  row: z.int().min(1).max(12).optional(),
  w: z.int().min(1).max(12),
  h: z.int().min(1).max(12),
});

const ConfigSchema = z.strictObject({
  title: z.string().trim().min(1).default("dot.dash"),
  sample: z
    .strictObject({
      interval: duration("2s", 1_000, 60_000),
      history: duration("1h", 300_000, 6 * 3_600_000),
    })
    .prefault({}),
  machines: z.array(MachineSchema).default([{ id: "local" }]),
  containers: z
    .strictObject({
      /** Name patterns to leave off the dashboard, with * and ? wildcards. */
      hide: z.array(z.string()).default([]),
      /** Turn each published port into a link. */
      portLinks: z.boolean().default(true),
      overrides: z.record(z.string(), OverrideSchema).default({}),
    })
    .prefault({}),
  services: z.array(ServiceSchema).default([]),
  actions: z
    .strictObject({
      enabled: z.boolean().default(true),
      /** Tailscale logins allowed to act. Empty means everyone who can reach the dashboard. */
      allow: z.array(z.string().trim().toLowerCase()).default([]),
    })
    .prefault({}),
  layout: z.array(TileSchema).optional(),
  alerts: z
    .strictObject({
      /** A self-hosted ntfy server to publish to. Alerts are off until this is set. */
      ntfy: z
        .strictObject({
          url: webUrl,
          topic: z.string().regex(/^[\w-]{1,64}$/, "use letters, digits, - and _"),
          /** An access token, for a server that does not let anyone publish. */
          token: optionalText,
        })
        .optional(),
      /** Where tapping a notification goes, usually this dashboard's address. */
      link: webUrl.optional(),
      /** How long a machine has to go unanswered before it counts as down. */
      offlineAfter: duration("1m", 10_000, 3_600_000),
    })
    .prefault({}),
});

type Parsed = z.output<typeof ConfigSchema>;
export type MachineConfig = Parsed["machines"][number];
export type ServiceConfig = Parsed["services"][number] & { id: string };
export type ContainerOverride = z.output<typeof OverrideSchema>;
export type AlertsConfig = Parsed["alerts"];

export interface Config extends Omit<Parsed, "services" | "layout"> {
  services: ServiceConfig[];
  layout: TileSpec[] | null;
  /** Directory the config file lives in; icons are served from its `icons` folder. */
  dir: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Replaces `${NAME}` in every string of a parsed document with the environment variable. */
function interpolate(
  node: unknown,
  env: Record<string, string | undefined>,
  missing: Set<string>,
): unknown {
  if (typeof node === "string") {
    return node.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const value = env[name];
      if (value === undefined) missing.add(name);
      return value ?? "";
    });
  }
  if (Array.isArray(node)) return node.map((item) => interpolate(item, env, missing));
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, interpolate(value, env, missing)]),
    );
  }
  return node;
}

export function parseConfig(
  source: string,
  dir: string,
  env: Record<string, string | undefined> = process.env,
): Config {
  let document: unknown;
  try {
    document = source.trim() === "" ? {} : Bun.YAML.parse(source);
  } catch (error) {
    throw new ConfigError(`Not valid YAML: ${error instanceof Error ? error.message : error}`);
  }
  if (document === null || document === undefined) document = {};

  const missing = new Set<string>();
  const resolved = interpolate(document, env, missing);
  if (missing.size > 0) {
    throw new ConfigError(`Environment variables not set: ${[...missing].join(", ")}`);
  }
  const result = ConfigSchema.safeParse(resolved);
  if (!result.success) throw new ConfigError(z.prettifyError(result.error));

  const parsed = result.data;
  const ids = new Set<string>();
  for (const machine of parsed.machines) {
    if (ids.has(machine.id)) throw new ConfigError(`Machine id "${machine.id}" is used twice`);
    ids.add(machine.id);
  }
  if (parsed.machines.filter((m) => !m.url).length > 1) {
    throw new ConfigError("Only one machine can be local; give the others a url");
  }
  if (parsed.machines.length === 0) throw new ConfigError("List at least one machine");

  const seen = new Map<string, number>();
  const services = parsed.services.map((service) => {
    const base = slugify(service.name);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { ...service, id: count === 0 ? base : `${base}-${count + 1}` };
  });

  return { ...parsed, services, layout: parsed.layout ?? null, dir };
}

/** Loads the config file, or the defaults when there is none. */
export async function loadConfig(path: string): Promise<Config> {
  const dir = dirname(path);
  if (!existsSync(path)) return parseConfig("", dir);
  return parseConfig(await readFile(path, "utf8"), dir);
}
