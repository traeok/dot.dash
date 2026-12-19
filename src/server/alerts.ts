import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ContainerInfo, DockerStatus, ServiceState } from "../shared/types";
import type { AlertsConfig, Config, MachineConfig } from "./config";
import { errorMessage, globToRegExp, log } from "./util";

/**
 * Down alerts. Every machine, Docker engine, container and service the
 * dashboard watches is a condition that is failing, fine, or unknown for now.
 * A condition that keeps failing long enough sends one notice, and one more
 * when it has been fine long enough; nothing in between. Open alerts are kept
 * on disk, so a restart or a config reload does not send them again, and so
 * are the notices not delivered yet, so a restart does not lose them either.
 */

export interface Notice {
  kind: "down" | "up";
  title: string;
  message: string;
}

/** A notice waiting to be delivered, and when it was raised. */
export interface Queued {
  notice: Notice;
  at: number;
}

/** Where notices go. */
export interface Notifier {
  configure(settings: AlertsConfig): void;
  /** Takes a notice for delivery; it is in the outbox by the time this returns. */
  send(notice: Notice): void;
  stop(): void;
  /** The notices not delivered yet, oldest first. */
  outbox(): Queued[];
  /** Takes back what an earlier run did not get to deliver. */
  restore(queued: Queued[]): void;
  /** Has `listener` called whenever a notice leaves the outbox, delivered or dropped. */
  onSettled(listener: () => void): void;
}

/** What the hub tells the alerts about. */
export interface AlertSink {
  machineStatus(id: string, online: boolean, error: string | null): void;
  containers(id: string, docker: DockerStatus, containers: ContainerInfo[]): void;
  service(state: ServiceState): void;
}

interface Reading {
  failing: boolean;
  /** What it is about, as a notice names it: "nas", "Jellyfin on atlas". */
  subject: string;
  /** What became of it: "is unreachable", "is back". */
  what: string;
  message: string;
}

interface Rule {
  /** How long a condition has to keep failing before the alert goes out. */
  fireAfter: number;
  /** How long it has to be fine again before the recovery goes out. */
  clearAfter: number;
  /**
   * The alert goes out only with a reading that still fails once the wait is over, never
   * from a tick: by then the last reading may be older than the wait.
   */
  fireOnReading?: boolean;
}

interface Tracked {
  /** Null while it cannot be told, as for the containers of a machine that is not answering. */
  reading: Reading | null;
  subject: string;
  rule: Rule;
  /** When the reading last turned from failing to fine or back. */
  since: number;
}

interface OpenAlert {
  /** When it started failing. */
  since: number;
}

/**
 * Docker has to stay unanswering this long; one slow reply is not an outage. A remote machine
 * repeats its last known status at every poll, so only a reading after the wait says it lasted.
 */
const DOCKER_RULE: Rule = { fireAfter: 30_000, clearAfter: 0, fireOnReading: true };
/** A container has to stay up this long to count as back, so a crash loop is one alert. */
const CONTAINER_RULE: Rule = { fireAfter: 0, clearAfter: 30_000 };
const SERVICE_RULE: Rule = { fireAfter: 0, clearAfter: 0 };
/** Failed checks in a row before a service counts as down. */
const SERVICE_FAILURES = 2;
const TICK_MS = 5_000;
/** Longer than this between ticks, the process was not running or the clock jumped. */
const GAP_MS = 3 * TICK_MS;

/** What a machine's `alerts` key comes to. */
interface MachineAlerts {
  /** The configured name or id, not the hostname, so a notice and its recovery agree. */
  name: string;
  remote: boolean;
  offline: boolean;
  containers: boolean;
  mute: RegExp[];
}

function machineAlerts(machine: MachineConfig): MachineAlerts {
  const setting = machine.alerts ?? true;
  const on = typeof setting === "boolean" ? setting : null;
  return {
    name: machine.name ?? machine.id,
    remote: Boolean(machine.url),
    offline: on ?? (setting as { offline?: boolean }).offline ?? true,
    containers: on ?? (setting as { containers?: boolean }).containers ?? true,
    mute: (typeof setting === "object" ? (setting.mute ?? []) : []).map(globToRegExp),
  };
}

/**
 * Stops that someone asked for: a clean exit, or the signals `docker stop` and
 * `docker kill` send. 137 is also what the kernel's out-of-memory killer leaves,
 * which Docker records separately.
 */
export function isCleanExit(container: Pick<ContainerInfo, "exitCode" | "oomKilled">): boolean {
  const code = container.exitCode;
  if (code === null || code === 0 || code === 130 || code === 143) return true;
  return code === 137 && !container.oomKilled;
}

/** Whether a container is in trouble, and how a notice would put it. */
export function containerReading(container: ContainerInfo, machine: string): Reading {
  const subject = `${container.label} on ${machine}`;
  const failing = (what: string, message: string) => ({ failing: true, subject, what, message });
  const fine = (what: string, message: string) => ({ failing: false, subject, what, message });
  switch (container.state) {
    case "dead":
      return failing("is dead", "Docker could not stop or remove it cleanly");
    case "restarting":
      return failing("keeps restarting", "It exits and Docker starts it again");
    case "exited":
      if (container.oomKilled) {
        return failing(
          "ran out of memory",
          `Killed by the kernel, exit code ${container.exitCode}`,
        );
      }
      if (!isCleanExit(container)) {
        return failing("stopped with an error", `Exited with code ${container.exitCode}`);
      }
      return fine("was stopped", "Stopped cleanly");
    case "running":
      if (container.health === "unhealthy") {
        return failing("is unhealthy", "Its health check is failing");
      }
      return fine("is back", "Running again");
    case "paused":
      return fine("was paused", "Paused, not running");
    case "created":
      return fine("was recreated", "Created, not started yet");
    case "removing":
      return fine("is being removed", "Docker is removing it");
    default:
      return fine("is back", `Now ${container.state}`);
  }
}

/** "45 seconds", "12 minutes", "3 hours 5 minutes", "2 days". */
export function span(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest ? `${unit(hours, "hour")} ${unit(rest, "minute")}` : unit(hours, "hour");
  }
  return unit(Math.round(hours / 24), "day");
}

export class Alerts implements AlertSink {
  private tracked = new Map<string, Tracked>();
  private open = new Map<string, OpenAlert>();
  private machines = new Map<string, MachineAlerts>();
  private services = new Map<string, boolean>();
  /** Machines whose Docker has answered since this process started; never saved. */
  private answered = new Set<string>();
  /**
   * Per machine, the containers already stopped with an error in the first listing its Docker
   * gave, kept quiet for as long as they stay stopped; never saved.
   */
  private stopped = new Map<string, Set<string>>();
  private enabled = false;
  private offlineAfter = 60_000;
  private timer: ReturnType<typeof setInterval> | undefined;
  private saveFailed = false;
  /** When the last tick ran, or a gap before it was noticed. */
  private ticked: number;

  /**
   * @param statePath where open alerts and undelivered notices are kept between runs;
   *   null keeps them in memory only
   */
  constructor(
    private readonly notifier: Notifier,
    private readonly statePath: string | null,
    private readonly now: () => number = Date.now,
  ) {
    this.ticked = this.now();
    this.load();
    // A notice that went out must not be on file as waiting, or a restart would send it again.
    this.notifier.onSettled(() => this.save());
  }

  configure(config: Config): void {
    this.enabled = Boolean(config.alerts.ntfy);
    this.offlineAfter = config.alerts.offlineAfter;
    this.notifier.configure(config.alerts);
    this.machines = new Map(config.machines.map((m) => [m.id, machineAlerts(m)]));
    this.services = new Map(config.services.map((s) => [s.id, s.alerts !== false]));
    // Whatever is no longer watched is let go without a word.
    for (const key of this.keys()) if (!this.watched(key)) this.forget(key);
    // While alerts are off nothing is heard, so what was heard last says nothing by the
    // time they are back. Open alerts stay open, for what is heard next to settle.
    if (!this.enabled) for (const key of this.tracked.keys()) this.hold(key);
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.notifier.stop();
  }

  /** Sends whatever has now failed, or been fine, for long enough. */
  tick(): void {
    const now = this.now();
    this.skipGap(now);
    this.ticked = now;
    if (!this.enabled) return;
    for (const key of this.tracked.keys()) this.evaluate(key, now, false);
  }

  /**
   * After a suspend or a clock set forward, what was heard last says nothing about
   * the time in between, so it is held until heard again, as when alerts were off.
   * Open alerts stay open, for what is heard next to settle.
   */
  private skipGap(now: number): void {
    // A clock set back must not turn this off until it catches up.
    if (this.ticked > now) this.ticked = now;
    if (now - this.ticked <= GAP_MS) return;
    for (const key of this.tracked.keys()) this.hold(key);
    // Noticed once: readings heard before the next tick count from here.
    this.ticked = now;
  }

  machineStatus(id: string, online: boolean, error: string | null): void {
    const settings = this.machines.get(id);
    if (!this.enabled || !settings) return;
    const { name } = settings;
    if (settings.remote && settings.offline) {
      this.observe(
        `machine:${id}`,
        online
          ? { failing: false, subject: name, what: "is back", message: "Answering again" }
          : {
              failing: true,
              subject: name,
              what: "is unreachable",
              message: `No answer for over ${span(this.offlineAfter)}${error ? `: ${error}` : ""}`,
            },
        { fireAfter: this.offlineAfter, clearAfter: 0 },
      );
    }
    // What was last heard of its containers says nothing about them now.
    if (!online) {
      for (const key of this.keys(`docker:${id}`, `container:${id}:`)) this.hold(key);
    }
  }

  containers(id: string, docker: DockerStatus, containers: ContainerInfo[]): void {
    const settings = this.machines.get(id);
    if (!this.enabled || !settings?.containers) return;
    const { name } = settings;
    if (!docker.available) {
      // A machine with no Docker never answers, and that is not an outage. An alert
      // left open by an earlier run stays open untouched until Docker answers.
      if (this.answered.has(id)) {
        this.observe(
          `docker:${id}`,
          {
            failing: true,
            subject: `Docker on ${name}`,
            what: "is not answering",
            message: docker.error ?? "No answer from the Docker engine",
          },
          DOCKER_RULE,
        );
      }
      for (const key of this.keys(`container:${id}:`)) this.hold(key);
      return;
    }
    const stopped = this.alreadyStopped(id, name, containers);
    this.answered.add(id);
    this.observe(
      `docker:${id}`,
      { failing: false, subject: `Docker on ${name}`, what: "is back", message: "Answering again" },
      DOCKER_RULE,
    );

    const seen = new Set<string>();
    for (const container of containers) {
      const key = `container:${id}:${container.name}`;
      if (container.muted || settings.mute.some((glob) => glob.test(container.name))) {
        this.forget(key);
        continue;
      }
      seen.add(key);
      if (stopped.has(key)) continue;
      this.observe(key, containerReading(container, name), CONTAINER_RULE);
    }
    // A container that failed and is now gone is no longer failing.
    for (const key of this.keys(`container:${id}:`)) {
      if (seen.has(key)) continue;
      if (!this.open.has(key)) {
        this.forget(key);
        continue;
      }
      const subject =
        this.tracked.get(key)?.subject ?? `${key.slice(`container:${id}:`.length)} on ${name}`;
      this.observe(
        key,
        { failing: false, subject, what: "was removed", message: "It is no longer on the machine" },
        CONTAINER_RULE,
      );
    }
  }

  service(state: ServiceState): void {
    if (!this.enabled || !this.services.get(state.id)) return;
    const key = `service:${state.id}`;
    if (state.status === "pending") {
      this.hold(key);
      return;
    }
    let failures = 0;
    for (let i = state.history.length - 1; i >= 0 && !state.history[i]?.ok; i--) failures++;
    // One miss is neither down nor back: history starts over after a restart or a reload.
    if (failures > 0 && failures < SERVICE_FAILURES) {
      this.hold(key);
      return;
    }
    this.observe(
      key,
      failures >= SERVICE_FAILURES
        ? {
            failing: true,
            subject: state.name,
            what: "is down",
            message: `Failed ${failures} checks in a row${state.message ? `: ${state.message}` : ""}`,
          }
        : {
            failing: false,
            subject: state.name,
            what: "is back up",
            message:
              state.latency === null ? "Answering again" : `Answering again in ${state.latency} ms`,
          },
      SERVICE_RULE,
    );
  }

  /** Keys of everything tracked or alerted on, optionally only those starting with a prefix. */
  private keys(...prefixes: string[]): string[] {
    const all = new Set([...this.tracked.keys(), ...this.open.keys()]);
    return [...all].filter(
      (key) => prefixes.length === 0 || prefixes.some((p) => key.startsWith(p)),
    );
  }

  private watched(key: string): boolean {
    const [kind, id = "", name = ""] = key.split(":");
    if (kind === "service") return this.services.get(id) === true;
    const machine = this.machines.get(id);
    if (!machine) return false;
    if (kind === "machine") return machine.remote && machine.offline;
    if (kind === "docker") return machine.containers;
    return machine.containers && !machine.mute.some((glob) => glob.test(name));
  }

  /**
   * The containers of a machine to say nothing about: those that had already stopped with an
   * error in the first listing from its Docker, with no alert open from before, for as long as
   * they stay stopped. When they failed is not known. Seen in any other state, or gone from a
   * listing, a container is like any other again.
   */
  private alreadyStopped(id: string, name: string, containers: ContainerInfo[]): Set<string> {
    const first = !this.answered.has(id);
    const before = this.stopped.get(id);
    const stopped = new Set<string>();
    for (const container of containers) {
      if (container.state !== "exited") continue;
      const key = `container:${id}:${container.name}`;
      if (
        before?.has(key) ||
        (first && !this.open.has(key) && containerReading(container, name).failing)
      ) {
        stopped.add(key);
      }
    }
    this.stopped.set(id, stopped);
    return stopped;
  }

  private observe(key: string, reading: Reading, rule: Rule): void {
    const now = this.now();
    this.skipGap(now);
    const previous = this.tracked.get(key);
    const changed = !previous?.reading || previous.reading.failing !== reading.failing;
    this.tracked.set(key, {
      reading,
      subject: reading.subject,
      rule,
      since: changed ? now : previous.since,
    });
    this.evaluate(key, now, true);
  }

  private hold(key: string): void {
    const tracked = this.tracked.get(key);
    if (tracked) tracked.reading = null;
  }

  private forget(key: string): void {
    this.tracked.delete(key);
    if (this.open.delete(key)) this.save();
  }

  /** @param heard whether a reading has just come in, rather than a tick */
  private evaluate(key: string, now: number, heard: boolean): void {
    const tracked = this.tracked.get(key);
    if (!tracked?.reading) return;
    // After the clock is set back, a wait starts over rather than lasting until it catches up.
    if (tracked.since > now) tracked.since = now;
    const { reading, rule, since } = tracked;
    const open = this.open.get(key);
    const mayFire = heard || !rule.fireOnReading;
    if (reading.failing && !open && mayFire && now - since >= rule.fireAfter) {
      this.open.set(key, { since });
      this.notifier.send({
        kind: "down",
        title: `${reading.subject} ${reading.what}`,
        message: reading.message,
      });
      // One write for the open alert and its notice: a restart finds both or neither.
      this.save();
    } else if (!reading.failing && open && now - since >= rule.clearAfter) {
      this.open.delete(key);
      this.notifier.send({
        kind: "up",
        title: `${reading.subject} ${reading.what}`,
        message: `${reading.message}. Down for ${span(since - open.since)}.`,
      });
      this.save();
    }
  }

  private load(): void {
    if (!this.statePath) return;
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(this.statePath, "utf8"));
    } catch (error) {
      // No file is how every setup starts. Anything else is a file that cannot be used.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") this.ignoreState(errorMessage(error));
      return;
    }
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) {
      this.ignoreState("it does not hold a JSON object");
      return;
    }
    const state = saved as Record<string, unknown>;
    // Before notices were kept here too, the file was the open alerts and nothing else.
    const current = Array.isArray(state.outbox);
    const open = (current ? (state.open ?? {}) : state) as Record<string, OpenAlert | null>;
    for (const [key, alert] of Object.entries(open)) {
      // Only what is still used is taken, so what an older version wrote goes with the next save.
      if (typeof alert?.since === "number") this.open.set(key, { since: alert.since });
    }
    if (current) this.notifier.restore((state.outbox as unknown[]).filter(isQueued));
  }

  /** Says once, at start, that the state file is not used. It is left as it is until a save. */
  private ignoreState(reason: string): void {
    log(
      "warn",
      `Ignoring ${this.statePath}, which cannot be used: ${reason}. Starting with no open alerts; the next save replaces the file`,
    );
  }

  private save(): void {
    if (!this.statePath) return;
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const temporary = `${this.statePath}.tmp`;
      const state = { open: Object.fromEntries(this.open), outbox: this.notifier.outbox() };
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
      renameSync(temporary, this.statePath);
      this.saveFailed = false;
    } catch (error) {
      if (!this.saveFailed) {
        log(
          "warn",
          `Could not save open alerts to ${this.statePath}: ${errorMessage(error)}. They will be sent again after a restart; make the directory writable or set DOTDASH_STATE`,
        );
      }
      this.saveFailed = true;
    }
  }
}

/** Whether an entry read from the state file is a notice that can be sent. */
function isQueued(entry: unknown): entry is Queued {
  const { notice, at } = (entry ?? {}) as Partial<Queued>;
  return (
    typeof at === "number" &&
    (notice?.kind === "down" || notice?.kind === "up") &&
    typeof notice.title === "string" &&
    typeof notice.message === "string"
  );
}

/**
 * A notice not delivered this long after it was raised is dropped; it would
 * only confuse by then.
 */
const GIVE_UP_MS = 6 * 3_600_000;
const RETRY_MS = 30_000;
const MAX_QUEUE = 200;
/**
 * Answers that say the request itself is wrong: malformed, not allowed or too
 * large. Asking again cannot change them, and since notices go out in order,
 * one that can never be delivered must not hold up those behind it.
 */
const REFUSALS = new Set([400, 401, 403, 413]);

/** Publishes notices to a self-hosted ntfy server, retrying while it cannot be reached. */
export class Ntfy implements Notifier {
  private settings: AlertsConfig["ntfy"] | null = null;
  private link: string | null = null;
  private queue: Queued[] = [];
  /** The notice on its way to the server right now. */
  private sending: Queued | null = null;
  private pending: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** Why the last attempt failed, so the log says it once and again only when it changes. */
  private failing: string | null = null;
  private settled: () => void = () => {};

  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    /** How long one request may go unanswered before it is given up and tried again later. */
    private readonly timeout: number = 10_000,
  ) {}

  configure(settings: AlertsConfig): void {
    this.settings = settings.ntfy ?? null;
    this.link = settings.link ?? null;
    // What an earlier run left behind, or what waited on a wrong address, goes out now.
    if (this.queue.length > 0) void this.flush();
  }

  outbox(): Queued[] {
    return [...this.queue];
  }

  restore(queued: Queued[]): void {
    this.queue = [...queued, ...this.queue].slice(-MAX_QUEUE);
  }

  onSettled(listener: () => void): void {
    this.settled = listener;
  }

  send(notice: Notice): void {
    log("info", `Alert: ${notice.title}. ${notice.message}`);
    this.queue.push({ notice, at: this.now() });
    if (this.queue.length > MAX_QUEUE) {
      // The oldest makes room, but never the one on its way: it may yet
      // arrive, and is tried again if it does not.
      const [evicted] = this.queue.splice(this.queue[0] === this.sending ? 1 : 0, 1);
      if (evicted) {
        log("error", `Alert dropped, "${evicted.notice.title}":`, "too many are waiting");
      }
    }
    void this.flush();
  }

  stop(): void {
    clearTimeout(this.retry);
  }

  /** Sends what is queued, in order. Resolves once the queue is empty or delivery has to wait. */
  flush(): Promise<void> {
    this.pending ??= this.drain().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async drain(): Promise<void> {
    clearTimeout(this.retry);
    while (this.queue.length > 0) {
      const item = this.queue[0] as Queued;
      this.sending = item;
      try {
        // How late it is counts from now, at each try, and is never kept with the notice.
        await this.publish(item.notice, this.now() - item.at);
        this.remove(item);
        if (this.failing) log("info", "ntfy is answering again");
        this.failing = null;
      } catch (error) {
        if (error instanceof Refused || this.now() - item.at > GIVE_UP_MS) {
          log("error", `Alert dropped, "${item.notice.title}":`, error);
          this.remove(item);
          continue;
        }
        const reason = errorMessage(error);
        if (this.failing !== reason)
          log("warn", "Could not deliver to ntfy, will keep trying:", reason);
        this.failing = reason;
        this.retry = setTimeout(() => void this.flush(), RETRY_MS);
        return;
      } finally {
        this.sending = null;
      }
    }
  }

  /** Takes out the notice that was sent, wherever the queue has it by now. */
  private remove(item: Queued): void {
    const index = this.queue.indexOf(item);
    if (index >= 0) this.queue.splice(index, 1);
    this.settled();
  }

  /** @param waited how long ago the notice was raised, in milliseconds */
  private async publish(notice: Notice, waited: number): Promise<void> {
    const settings = this.settings;
    if (!settings) throw new Refused("Alerts are not set up");
    const down = notice.kind === "down";
    const url = `${settings.url.replace(/\/+$/, "")}/`;
    const response = await this.fetcher(url, {
      method: "POST",
      // Followed, a redirect turns the POST into a GET, and its 200 would pass for a delivery.
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        ...(settings.token ? { authorization: `Bearer ${settings.token}` } : {}),
      },
      body: JSON.stringify({
        topic: settings.topic,
        title: notice.title,
        message: arriving(notice.message, waited),
        priority: down ? 4 : 3,
        tags: [down ? "rotating_light" : "white_check_mark"],
        ...(this.link ? { click: this.link } : {}),
      }),
      signal: AbortSignal.timeout(this.timeout),
    });
    await response.body?.cancel();
    if (response.ok) return;
    const message = `ntfy answered ${response.status}`;
    if (response.status >= 300 && response.status < 400) {
      // Kept and tried again, so the notice goes out once the address is put right.
      throw new Error(
        `${message}, a redirect${redirectTarget(response, url)}; set alerts.ntfy.url to the final address`,
      );
    }
    // Anything else may pass: a busy or restarting server, or a proxy answering 404 in its place.
    if (REFUSALS.has(response.status)) {
      throw new Refused(
        response.status === 401 || response.status === 403
          ? `${message}; check alerts.ntfy.token`
          : message,
      );
    }
    throw new Error(message);
  }
}

/** A notice that took this long to arrive says so. */
const LATE_MS = 60_000;

/**
 * The message of a notice as it goes out `waited` milliseconds after it was
 * raised. ntfy shows when a notice arrived, so a "down" and its "back" that
 * sat out the same outage would read as one moment; from a minute on, a last
 * line says how long before that it happened. Not as a time of day: the clock
 * here is often UTC in a container, and would mislead.
 */
function arriving(message: string, waited: number): string {
  if (waited < LATE_MS) return message;
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const minutes = Math.floor(waited / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  // From two days on in whole days, as span() puts it.
  const ago =
    hours === 0
      ? unit(minutes, "minute")
      : hours >= 48
        ? unit(Math.round(hours / 24), "day")
        : `${unit(hours, "hour")}${rest ? ` ${unit(rest, "minute")}` : ""}`;
  const line = `Happened ${ago} before this arrived.`;
  return message ? `${message}\n${line}` : line;
}

/** " to https://…" for the log, or nothing when the reply does not say where. */
function redirectTarget(response: Response, from: string): string {
  const location = response.headers.get("location");
  if (!location) return "";
  try {
    return ` to ${new URL(location, from).href}`;
  } catch {
    return ` to ${location}`;
  }
}

class Refused extends Error {
  override name = "Refused";
}
