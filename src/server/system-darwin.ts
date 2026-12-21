import { existsSync } from "node:fs";
import { arch, cpus, hostname, loadavg, release, totalmem } from "node:os";
import type { FsUsage, GpuReading, MachineInfo, SystemSample } from "../shared/types";
import {
  type CpuTimes,
  cpuPercent,
  type MountEntry,
  measureUsage,
  type NetCounters,
  type VitalsReader,
} from "./system";

/**
 * On macOS, vitals come from the tools that ship with the system. None of them
 * need root. They are called by full path because launchd starts programs with
 * a bare PATH.
 */

export interface VmStat {
  used: number;
  cache: number;
}

/**
 * Parses `vm_stat` into bytes. Used is what Activity Monitor calls "Memory
 * Used": app memory, wired memory and what the compressor occupies. Cache is
 * its "Cached Files", which the kernel hands back on demand.
 */
export function parseVmStat(text: string): VmStat {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
  const pages = new Map<string, number>();
  for (const match of text.matchAll(/^"?([^":\n]+)"?:\s+(\d+)\.?$/gm)) {
    pages.set(match[1] as string, Number(match[2]));
  }
  const count = (name: string) => pages.get(name) ?? 0;
  const purgeable = count("Pages purgeable");
  const app = Math.max(0, count("Anonymous pages") - purgeable);
  return {
    used: (app + count("Pages wired down") + count("Pages occupied by compressor")) * pageSize,
    cache: (count("File-backed pages") + purgeable) * pageSize,
  };
}

/** Parses `sysctl -n vm.swapusage`: "total = 2048.00M  used = 1024.50M  free = ...". */
export function parseSwapUsage(text: string): { total: number; used: number } {
  const field = (name: string) => {
    const match = new RegExp(`${name} = ([\\d.]+)([KMGT]?)`).exec(text);
    if (!match) return 0;
    const power = ["", "K", "M", "G", "T"].indexOf(match[2] ?? "");
    return Math.round(Number(match[1]) * 1024 ** power);
  };
  return { total: field("total"), used: field("used") };
}

/**
 * Parses `netstat -ibn` into byte counters per interface. Each interface has
 * one <Link#n> row and then one per address repeating the same counters. The
 * hardware address is blank for some, so columns are counted from the right.
 */
export function parseNetstatIbn(text: string): NetCounters[] {
  const out: NetCounters[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("<Link#")) continue;
    // ... Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
    const fields = line.trim().split(/\s+/);
    const rx = Number(fields.at(-5));
    const tx = Number(fields.at(-2));
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    // A trailing * marks an interface that is down.
    out.push({ name: (fields[0] as string).replace(/\*$/, ""), rx, tx });
  }
  return out;
}

const VIRTUAL_IFACE =
  /^(lo|utun|awdl|llw|bridge|anpi|ap|gif|stf|nan|vmenet|vmnet|feth|ipsec|ppp|tap|tun)\d*$/;

/**
 * Picks device names out of `networksetup -listallhardwareports`. A bridge is
 * left out because its members are listed too and would be counted twice.
 */
export function parseHardwarePorts(text: string): string[] {
  return [...text.matchAll(/^Device: (\S+)$/gm)]
    .map((match) => match[1] as string)
    .filter((name) => !VIRTUAL_IFACE.test(name));
}

/**
 * Sums bytes read and written across drives in
 * `ioreg -r -c IOBlockStorageDevice -l -d 2 -w0`. Mounted disk images appear as
 * devices of their own, and are skipped: the drive holding the image file
 * already counts that traffic.
 */
export function parseIoregDisks(text: string): { read: number; write: number } {
  let read = 0;
  let write = 0;
  for (const device of text.split(/^\+-o /m)) {
    if (/"Physical Interconnect"="Virtual Interface"/.test(device)) continue;
    read += Number(/"Bytes \(Read\)"=(\d+)/.exec(device)?.[1] ?? 0);
    write += Number(/"Bytes \(Write\)"=(\d+)/.exec(device)?.[1] ?? 0);
  }
  return { read, write };
}

const DATA_VOLUME = "/System/Volumes/Data";

export interface MacMount extends MountEntry {
  /** Where to measure it, when that differs from the path shown. */
  path: string;
}

/**
 * Picks the volumes worth showing out of `mount`, or exactly the `wanted` ones.
 * The volume at / is the sealed system image; what people think of as their
 * disk is the data volume, so that one is reported as /. Volumes in one APFS
 * container share its free space, so each container is listed once.
 */
export function parseMacMounts(text: string, wanted?: string[]): MacMount[] {
  const all: (MacMount & { hidden: boolean })[] = [];
  for (const line of text.split("\n")) {
    const match = /^(.+?) on (\/.*) \(([^()]+)\)$/.exec(line);
    if (!match) continue;
    const [, device, path, options] = match as unknown as [string, string, string, string];
    const [type = "", ...flags] = options.split(", ");
    all.push({
      device,
      path,
      mount: path === DATA_VOLUME ? "/" : path,
      type,
      // Read-only volumes are installers and simulator images; nobrowse ones are the system's own.
      hidden:
        path !== DATA_VOLUME &&
        (flags.includes("nobrowse") || flags.includes("read-only") || /TimeMachine/.test(path)),
    });
  }
  const hasData = all.some((entry) => entry.path === DATA_VOLUME);

  const byPool = new Map<string, MacMount>();
  for (const { hidden, ...entry } of all) {
    if (entry.path === "/" && hasData) continue;
    if (wanted?.length ? !wanted.includes(entry.mount) : hidden && entry.path !== "/") continue;
    const pool =
      entry.type === "apfs" ? entry.device.replace(/^(\/dev\/disk\d+)s.*$/, "$1") : entry.device;
    // Volumes asked for by name are all shown, even when they share a container.
    const key = wanted?.length ? entry.mount : pool;
    const known = byPool.get(key);
    if (!known || entry.mount.length < known.mount.length) byPool.set(key, entry);
  }
  return [...byPool.values()];
}

async function run(...command: string[]): Promise<string> {
  const child = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5000,
    env: { ...process.env, LC_ALL: "C" },
  });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`${command[0]} failed (${child.signalCode ?? code})`);
  return text;
}

async function runOr(fallback: string, ...command: string[]): Promise<string> {
  try {
    return await run(...command);
  } catch {
    return fallback;
  }
}

/** Finds macmon on the PATH or where Homebrew puts it, which launchd's PATH leaves out. */
function findMacmon(): string | null {
  return (
    Bun.which("macmon") ??
    ["/opt/homebrew/bin/macmon", "/usr/local/bin/macmon"].find((path) => existsSync(path)) ??
    null
  );
}

/**
 * The GPU in one line of `macmon pipe`, or null when the line has none. macmon 0.8.0 and
 * later print `gpu_active_ratio`, the share of the interval the GPU was busy (0 to 1).
 * Earlier releases printed only `gpu_usage: [MHz, ratio]`, a ratio scaled by frequency,
 * which later ones keep as an alias; it is the fallback, and reads lower at low clocks.
 */
export function parseMacmonGpu(line: string): GpuReading | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  if (!json || typeof json !== "object") return null;
  const data = json as {
    gpu_active_ratio?: unknown;
    gpu_usage?: unknown;
    temp?: { gpu_temp_avg?: unknown } | null;
  };
  const legacy = Array.isArray(data.gpu_usage) ? data.gpu_usage[1] : undefined;
  const ratio =
    typeof data.gpu_active_ratio === "number"
      ? data.gpu_active_ratio
      : typeof legacy === "number"
        ? legacy
        : null;
  if (ratio === null || !Number.isFinite(ratio)) return null;
  const temp = data.temp?.gpu_temp_avg;
  return {
    name: null,
    usage: Math.min(100, Math.max(0, Math.round(ratio * 1000) / 10)),
    memUsed: null,
    memTotal: null,
    temp: typeof temp === "number" && temp > 0 ? Math.round(temp * 10) / 10 : null,
  };
}

/**
 * CPU temperature from macmon, when it is installed. macOS has no public way to
 * read it on Apple Silicon, so without macmon there is none to show; the same goes
 * for how busy the GPU is, which comes from the same output. One child
 * process is kept running, and started again at most once a minute if it dies.
 */
export class MacmonTemp {
  private child: ReturnType<typeof Bun.spawn> | null = null;
  private latest: { value: number; at: number } | null = null;
  private gpu: { reading: GpuReading; at: number } | null = null;
  private startedAt = 0;
  private stopped = false;

  constructor(private readonly find: () => string | null = findMacmon) {}

  read(now = Date.now()): number | null {
    if (!this.child && !this.stopped && now - this.startedAt >= 60_000) this.start(now);
    // A reading that has gone stale is worse than none.
    return this.latest && now - this.latest.at < 10_000 ? this.latest.value : null;
  }

  /** The GPU from the same macmon, as fresh as the temperature has to be; none without it. */
  gpus(now = Date.now()): GpuReading[] {
    return this.gpu && now - this.gpu.at < 10_000 ? [this.gpu.reading] : [];
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
    this.child = null;
  }

  private start(now: number): void {
    this.startedAt = now;
    const path = this.find();
    if (!path) return;
    try {
      const child = Bun.spawn([path, "pipe", "-i", "2000"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      this.child = child;
      void this.follow(child.stdout).finally(() => {
        child.kill();
        if (this.child === child) this.child = null;
      });
    } catch {
      // Not runnable; try again in a minute.
    }
  }

  private async follow(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const value = Number(/"cpu_temp_avg"\s*:\s*([\d.]+)/.exec(line)?.[1]);
          if (value > 0) this.latest = { value: Math.round(value * 10) / 10, at: Date.now() };
          const gpu = parseMacmonGpu(line);
          this.gpu = gpu ? { reading: gpu, at: Date.now() } : null;
        }
      }
    } catch {
      // The child went away mid-read.
    }
  }
}

export class DarwinSystemReader implements VitalsReader {
  private prevCores: CpuTimes[] | null = null;
  private prevNet: { counters: Map<string, NetCounters>; at: number } | null = null;
  private prevDisk: { read: number; write: number; at: number } | null = null;
  private physical: Set<string> | null = null;
  private physicalAt = 0;
  private readonly temp = new MacmonTemp();

  constructor(private readonly mounts?: string[]) {}

  stop(): void {
    this.temp.stop();
  }

  async info(): Promise<Omit<MachineInfo, "docker">> {
    const [name, version, model, boot] = await Promise.all([
      runOr("", "/usr/sbin/scutil", "--get", "ComputerName"),
      runOr("", "/usr/bin/sw_vers", "-productVersion"),
      runOr("", "/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"),
      runOr("", "/usr/sbin/sysctl", "-n", "kern.boottime"),
    ]);
    const bootSeconds = Number(/sec = (\d+)/.exec(boot)?.[1] ?? 0);
    return {
      hostname: name.trim() || hostname().replace(/\.local(domain)?$/, ""),
      os: `macOS ${version.trim()}`.trim(),
      kernel: `Darwin ${release()}`,
      arch: arch(),
      // Intel names look like "Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz".
      cpuModel:
        model
          .replace(/\((R|TM)\)/gi, "")
          .replace(/\s+CPU\b/i, "")
          .replace(/\s+@.*$/, "")
          .trim() || "Unknown CPU",
      cores: cpus().length,
      bootTime: bootSeconds ? bootSeconds * 1000 : Date.now(),
    };
  }

  /** Physical network interfaces, re-read every minute so hot-plugged ones show up. */
  private async physicalInterfaces(names: string[]): Promise<Set<string>> {
    const now = Date.now();
    if (this.physical && now - this.physicalAt < 60_000) return this.physical;
    const listed = parseHardwarePorts(
      await runOr("", "/usr/sbin/networksetup", "-listallhardwareports"),
    );
    this.physical = new Set(
      listed.length > 0 ? listed : names.filter((name) => !VIRTUAL_IFACE.test(name)),
    );
    this.physicalAt = now;
    return this.physical;
  }

  async sample(): Promise<SystemSample> {
    const [vmStat, swapUsage, netstat, ioreg] = await Promise.all([
      run("/usr/bin/vm_stat"),
      runOr("", "/usr/sbin/sysctl", "-n", "vm.swapusage"),
      runOr("", "/usr/sbin/netstat", "-ibn"),
      runOr("", "/usr/sbin/ioreg", "-r", "-c", "IOBlockStorageDevice", "-l", "-d", "2", "-w0"),
    ]);
    const cores = cpus().map(({ times }): CpuTimes => {
      const { user, nice, sys, idle, irq } = times;
      return { idle, total: user + nice + sys + idle + irq };
    });
    const now = Date.now();

    const prevCores = this.prevCores;
    this.prevCores = cores;
    const perCore = cores.map((core, i) => cpuPercent(prevCores?.[i], core));

    const memTotal = totalmem();
    const mem = parseVmStat(vmStat);
    const memUsed = Math.min(memTotal, mem.used);
    const swap = parseSwapUsage(swapUsage);

    // Compared interface by interface, so one that comes or goes is not mistaken for traffic.
    const interfaces = parseNetstatIbn(netstat);
    const physical = await this.physicalInterfaces(interfaces.map((i) => i.name));
    const counters = new Map(
      interfaces.filter((i) => physical.has(i.name)).map((i) => [i.name, i]),
    );
    let rx = 0;
    let tx = 0;
    for (const [name, counter] of counters) {
      const before = this.prevNet?.counters.get(name);
      if (!before) continue;
      rx += Math.max(0, counter.rx - before.rx);
      tx += Math.max(0, counter.tx - before.tx);
    }
    const netSeconds = this.prevNet ? (now - this.prevNet.at) / 1000 : 0;
    // A failed reading keeps the old counters, so the next rate spans the gap.
    if (counters.size > 0) this.prevNet = { counters, at: now };

    const disk = parseIoregDisks(ioreg);
    const prevDisk = this.prevDisk;
    const diskSeconds = prevDisk ? (now - prevDisk.at) / 1000 : 0;
    const rate = (next: number, before: number | undefined, seconds: number) =>
      before !== undefined && seconds > 0 ? Math.max(0, (next - before) / seconds) : 0;
    const readDisks = disk.read > 0 || disk.write > 0;
    if (readDisks) this.prevDisk = { ...disk, at: now };

    return {
      t: now,
      cpu: cpuPercent(prevCores ? sumTimes(prevCores) : undefined, sumTimes(cores)),
      cores: perCore,
      load: loadavg() as [number, number, number],
      memUsed,
      memCache: Math.min(memTotal - memUsed, mem.cache),
      memTotal,
      swapUsed: swap.used,
      swapTotal: swap.total,
      netRx: netSeconds > 0 ? rx / netSeconds : 0,
      netTx: netSeconds > 0 ? tx / netSeconds : 0,
      diskRead: readDisks ? rate(disk.read, prevDisk?.read, diskSeconds) : 0,
      diskWrite: readDisks ? rate(disk.write, prevDisk?.write, diskSeconds) : 0,
      temp: this.temp.read(now),
      gpus: this.temp.gpus(now),
    };
  }

  async filesystems(): Promise<FsUsage[]> {
    const entries = parseMacMounts(await runOr("", "/sbin/mount"), this.mounts);
    const paths = new Map(entries.map((entry) => [entry.mount, entry.path]));
    return measureUsage(entries, (entry) => paths.get(entry.mount) ?? entry.mount);
  }
}

function sumTimes(cores: CpuTimes[]): CpuTimes {
  return cores.reduce(
    (sum, core) => ({ idle: sum.idle + core.idle, total: sum.total + core.total }),
    { idle: 0, total: 0 },
  );
}
