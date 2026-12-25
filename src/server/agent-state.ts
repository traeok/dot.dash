import { z } from "zod";
import { isUnsafeLink } from "../shared/links";
import type { ContainerInfo, Health } from "../shared/types";
import type { AgentState } from "./sources";

/**
 * The answer of another dot.dash to `/api/agent/state`, checked before any of it is kept
 * or sent on to a browser. The other machine may run an older or a newer dot.dash, so:
 *
 * - a key this version does not know is left out, not refused;
 * - a key added since the first version may be missing, and gets the value the code assumed
 *   before it existed;
 * - a key that is there has to be of the right type, and one of the known values where
 *   only some are allowed. The exception is a health this version has no name for, which
 *   counts as no health at all. A container state or a port protocol has no such
 *   "cannot tell" value, so an unknown one is refused rather than guessed at.
 */

const text = z.string();
const number = z.number();
const maybeText = z.string().nullable();
const maybeNumber = z.number().nullable();

const HEALTHS: readonly string[] = ["healthy", "unhealthy", "starting"] satisfies Health[];
const isHealth = (value: string | null): value is Health =>
  value === null || HEALTHS.includes(value);

const container = z.object({
  id: text,
  name: text,
  label: text,
  image: text,
  state: z.enum(["running", "exited", "paused", "restarting", "created", "dead", "removing"]),
  health: maybeText.transform((value) => (isHealth(value) ? value : null)),
  exitCode: maybeNumber,
  // These two came with alerts. A dot.dash from before then cannot tell, which reads as "no".
  oomKilled: z.boolean().default(false),
  muted: z.boolean().default(false),
  startedAt: maybeNumber,
  finishedAt: maybeNumber,
  createdAt: number,
  restarts: number,
  project: maybeText,
  group: maybeText,
  ports: z.array(z.object({ host: number, container: number, proto: z.enum(["tcp", "udp"]) })),
  url: maybeText,
  icon: maybeText,
  self: z.boolean(),
  cpu: maybeNumber,
  mem: maybeNumber,
  memLimit: maybeNumber,
  netRx: maybeNumber,
  netTx: maybeNumber,
  cpuHistory: z.array(number),
  memHistory: z.array(number),
  // Network history came later. A dot.dash from before then sends none, which reads as none yet.
  netRxHistory: z.array(number).default(() => []),
  netTxHistory: z.array(number).default(() => []),
});

const agentState = z.object({
  info: z
    .object({
      hostname: text,
      os: text,
      kernel: text,
      arch: text,
      cpuModel: text,
      cores: number,
      bootTime: number,
      docker: maybeText,
    })
    .nullable(),
  sample: z
    .object({
      t: number,
      cpu: number,
      cores: z.array(number),
      load: z.tuple([number, number, number]),
      memUsed: number,
      memCache: number,
      memTotal: number,
      swapUsed: number,
      swapTotal: number,
      netRx: number,
      netTx: number,
      diskRead: number,
      diskWrite: number,
      temp: maybeNumber,
      // GPUs came later. A dot.dash from before then sends none, which reads as no GPU.
      gpus: z
        .array(
          z.object({
            name: maybeText,
            usage: number,
            memUsed: maybeNumber,
            memTotal: maybeNumber,
            temp: maybeNumber,
          }),
        )
        .default(() => []),
    })
    .nullable(),
  fs: z.array(
    z.object({
      mount: text,
      device: text,
      type: text,
      total: number,
      used: number,
      avail: number,
    }),
  ),
  docker: z.object({ available: z.boolean(), error: maybeText }),
  containers: z.array(container),
});

// The schema and the type have to describe the same thing. When they do not, one of these
// two lines stops compiling: change the schema above along with `AgentState` and what it
// holds in src/shared/types.ts, and give a new key a default so older machines stay readable.
type Same<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
true satisfies Same<z.output<typeof agentState>, AgentState>;

export type AgentAnswer =
  | {
      ok: true;
      state: AgentState;
      /** Containers whose link would have run script. It is gone from `state`. */
      unlinked: ContainerInfo[];
    }
  /** What is wrong with it, the first thing only: "containers[2].ports: expected array". */
  | { ok: false; problem: string };

/** Reads the body of an answer to `/api/agent/state`. Never throws. */
export function readAgentState(body: string): AgentAnswer {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, problem: "not JSON" };
  }
  const result = agentState.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    return { ok: false, problem: issue ? describe(issue, json) : "not as expected" };
  }
  const state = result.data;
  const unlinked: ContainerInfo[] = [];
  for (const item of state.containers) {
    if (item.url === null || !isUnsafeLink(item.url)) continue;
    item.url = null;
    unlinked.push(item);
  }
  return { ok: true, state, unlinked };
}

/** Says where a problem is and what was expected there, without quoting what was sent. */
function describe(issue: z.core.$ZodIssue, json: unknown): string {
  let where = "";
  let value = json;
  for (const key of issue.path) {
    where += typeof key === "number" ? `[${key}]` : `${where ? "." : ""}${String(key)}`;
    value = (value as Record<PropertyKey, unknown> | null | undefined)?.[key];
  }
  return where ? `${where}: ${expectation(issue, value)}` : expectation(issue, value);
}

function expectation(issue: z.core.$ZodIssue, value: unknown): string {
  if (value === undefined) return "missing";
  if (issue.code === "invalid_type") {
    return `expected ${issue.expected === "tuple" ? "array" : issue.expected}`;
  }
  if (issue.code === "invalid_value") return `expected one of ${issue.values.join(", ")}`;
  if (issue.code === "too_small") return `expected ${issue.minimum} items`;
  if (issue.code === "too_big") return `expected ${issue.maximum} items`;
  return issue.message;
}
