import { existsSync } from "node:fs";
import { readdir, readFile, statfs } from "node:fs/promises";
import { arch, hostname, release } from "node:os";
import type { FsUsage, MachineInfo, SystemSample } from "../shared/types";

/** Reads one machine's vitals. There is one implementation per operating system. */
export interface VitalsReader {
  info(): Promise<Omit<MachineInfo, "docker">>;
  sample(): Promise<SystemSample>;
  filesystems(): Promise<FsUsage[]>;
  /** Lets go of anything kept running between samples. */
  stop(): void;
}

/**
 * On Linux, vitals come straight from /proc and /sys. Inside a container the
 * host's root is expected at `root` (see DOTDASH_HOST_ROOT); on bare metal
 * `root` is empty and the paths are the usual ones.
 */

export interface CpuTimes {
  idle: number;
  total: number;
}

/** Parses /proc/stat into the aggregate line and one entry per core. */
export function parseStat(text: string): { all: CpuTimes; cores: CpuTimes[] } {
  let all: CpuTimes = { idle: 0, total: 0 };
  const cores: CpuTimes[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu")) continue;
    const parts = line.trim().split(/\s+/);
    // user nice system idle iowait irq softirq steal; guest time is already inside user.
    const n = parts.slice(1, 9).map(Number);
    const times = {
      idle: (n[3] ?? 0) + (n[4] ?? 0),
      total: n.reduce((sum, value) => sum + (value || 0), 0),
    };
    if (parts[0] === "cpu") all = times;
    else cores.push(times);
  }
  return { all, cores };
}

export function cpuPercent(prev: CpuTimes | undefined, next: CpuTimes): number {
  if (!prev) return 0;
  const total = next.total - prev.total;
  if (total <= 0) return 0;
  const busy = total - (next.idle - prev.idle);
  return Math.min(100, Math.max(0, (busy / total) * 100));
}

/** Parses /proc/meminfo into bytes. */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)(?:\s+kB)?/.exec(line);
    if (match) out[match[1] as string] = Number(match[2]) * 1024;
  }
  return out;
}

export interface NetCounters {
  name: string;
  rx: number;
  tx: number;
}

/** Parses /proc/net/dev into byte counters per interface. */
export function parseNetDev(text: string): NetCounters[] {
  const out: NetCounters[] = [];
  for (const line of text.split("\n").slice(2)) {
    const [name, rest] = line.split(":");
    if (!name || !rest) continue;
    const fields = rest.trim().split(/\s+/).map(Number);
    out.push({ name: name.trim(), rx: fields[0] ?? 0, tx: fields[8] ?? 0 });
  }
  return out;
}

const VIRTUAL_IFACE = /^(lo|veth|docker|br-|virbr|tailscale|tun|tap|wg|zt|cni|flannel|cali|dummy)/;
const WHOLE_DISK = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

/** Sums bytes read and written across whole disks in /proc/diskstats. */
export function parseDiskstats(text: string): { read: number; write: number } {
  let read = 0;
  let write = 0;
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !WHOLE_DISK.test(f[2] ?? "")) continue;
    read += Number(f[5]) * 512;
    write += Number(f[9]) * 512;
  }
  return { read, write };
}

const REAL_FS = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "zfs",
  "f2fs",
  "bcachefs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "fuse.mergerfs",
  "fuse.rclone",
  "fuse.sshfs",
]);

const SKIP_MOUNT =
  /^\/(proc|sys|dev|boot|efi|snap|nix\/store|var\/lib\/(docker|containers|kubelet|lxc|lxd)|run\/(docker|containerd|user|credentials|lock))(\/|$)/;

export interface MountEntry {
  device: string;
  mount: string;
  type: string;
}

/**
 * Picks the mounts worth showing out of a mounts table. With a host root, only
 * what sits under it counts, and paths are reported as the host sees them.
 * One device mounted in several places (btrfs subvolumes) is listed once.
 */
export function parseMounts(text: string, root: string): MountEntry[] {
  const byDevice = new Map<string, MountEntry>();
  for (const line of text.split("\n")) {
    const [device, rawMount, type] = line.split(" ");
    if (!device || !rawMount || !type || !REAL_FS.has(type)) continue;
    let mount = rawMount.replace(/\\040/g, " ");
    if (root) {
      if (mount !== root && !mount.startsWith(`${root}/`)) continue;
      mount = mount.slice(root.length) || "/";
    }
    if (SKIP_MOUNT.test(mount)) continue;
    const known = byDevice.get(device);
    if (!known || mount.length < known.mount.length) byDevice.set(device, { device, mount, type });
  }
  return [...byDevice.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}

const CPU_SENSORS = ["coretemp", "k10temp", "zenpower", "cpu_thermal", "soc_thermal", "acpitz"];
const SENSOR_LABELS = /^(package id 0|tctl|tdie|cpu)/i;

async function read(path: string): Promise<string> {
  return readFile(path, "utf8");
}

async function readOr(path: string, fallback: string): Promise<string> {
  try {
    return await read(path);
  } catch {
    return fallback;
  }
}

export class LinuxSystemReader implements VitalsReader {
  private prevCpu: { all: CpuTimes; cores: CpuTimes[] } | null = null;
  private prevNet: { rx: number; tx: number; at: number } | null = null;
  private prevDisk: { read: number; write: number; at: number } | null = null;
  private tempPath: string | null | undefined;
  private physical: Set<string> | null = null;
  private physicalAt = 0;

  constructor(
    private readonly root = "",
    private readonly mounts?: string[],
  ) {}

  stop(): void {}

  /** Path inside the host root, falling back to the plain path if the root lacks it. */
  private path(p: string): string {
    if (!this.root) return p;
    const rooted = this.root + p;
    return existsSync(rooted) ? rooted : p;
  }

  async info(): Promise<Omit<MachineInfo, "docker">> {
    const [cpuinfo, osRelease, uptime, kernel, name] = await Promise.all([
      readOr("/proc/cpuinfo", ""),
      readOr(this.path("/etc/os-release"), ""),
      readOr("/proc/uptime", "0"),
      readOr("/proc/sys/kernel/osrelease", release()),
      readOr(this.path("/etc/hostname"), ""),
    ]);
    const model =
      /^model name\s*:\s*(.+)$/m.exec(cpuinfo)?.[1] ??
      /^(?:Model|Hardware|cpu model)\s*:\s*(.+)$/m.exec(cpuinfo)?.[1] ??
      "Unknown CPU";
    const cores = (cpuinfo.match(/^processor\s*:/gm) ?? []).length || navigator.hardwareConcurrency;
    const pretty = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(osRelease)?.[1] ?? "Linux";
    return {
      hostname: name.trim() || hostname(),
      os: pretty,
      kernel: kernel.trim(),
      arch: arch(),
      cpuModel: model
        .replace(/\((R|TM)\)/gi, "")
        .replace(/\s+(CPU|Processor)\b/gi, "")
        .replace(/\s+\d+-Core\b/i, "")
        .replace(/\s+@.*$/, "")
        .replace(/\s+/g, " ")
        .trim(),
      cores,
      bootTime: Date.now() - Number.parseFloat(uptime) * 1000,
    };
  }

  /** Physical network interfaces, re-read every minute so hot-plugged ones show up. */
  private async physicalInterfaces(names: string[]): Promise<Set<string>> {
    const now = Date.now();
    if (this.physical && now - this.physicalAt < 60_000) return this.physical;
    const base = this.path("/sys/class/net");
    const found = new Set<string>();
    for (const name of names) {
      if (existsSync(`${base}/${name}/device`)) found.add(name);
    }
    if (found.size === 0) {
      // No hardware visible (a bridged container, say): count everything that is not obviously virtual.
      for (const name of names) if (!VIRTUAL_IFACE.test(name)) found.add(name);
    }
    this.physical = found;
    this.physicalAt = now;
    return found;
  }

  private async findTempSensor(): Promise<string | null> {
    const base = this.path("/sys/class/hwmon");
    let best: { rank: number; path: string } | null = null;
    try {
      for (const dir of await readdir(base)) {
        const name = (await readOr(`${base}/${dir}/name`, "")).trim();
        const rank = CPU_SENSORS.indexOf(name);
        if (rank === -1 || (best && best.rank <= rank)) continue;
        let input = `${base}/${dir}/temp1_input`;
        for (const file of await readdir(`${base}/${dir}`)) {
          if (!/^temp\d+_label$/.test(file)) continue;
          const label = (await readOr(`${base}/${dir}/${file}`, "")).trim();
          if (SENSOR_LABELS.test(label)) {
            input = `${base}/${dir}/${file.replace("_label", "_input")}`;
            break;
          }
        }
        if (existsSync(input)) best = { rank, path: input };
      }
    } catch {
      // No hwmon tree at all.
    }
    if (best) return best.path;
    const zone = this.path("/sys/class/thermal/thermal_zone0/temp");
    return existsSync(zone) ? zone : null;
  }

  private async temperature(): Promise<number | null> {
    if (this.tempPath === undefined) this.tempPath = await this.findTempSensor();
    if (!this.tempPath) return null;
    const raw = Number.parseInt(await readOr(this.tempPath, ""), 10);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.round(raw / 100) / 10;
  }

  async sample(): Promise<SystemSample> {
    const [stat, meminfo, loadavg, netdev, diskstats, temp] = await Promise.all([
      read("/proc/stat"),
      read("/proc/meminfo"),
      read("/proc/loadavg"),
      readOr("/proc/net/dev", ""),
      readOr("/proc/diskstats", ""),
      this.temperature(),
    ]);
    const now = Date.now();

    const cpu = parseStat(stat);
    const prevCpu = this.prevCpu;
    this.prevCpu = cpu;

    const mem = parseMeminfo(meminfo);
    const memTotal = mem.MemTotal ?? 0;
    const available = mem.MemAvailable ?? (mem.MemFree ?? 0) + (mem.Cached ?? 0);
    const memUsed = Math.max(0, memTotal - available);
    // Cache is what the kernel can hand back on demand, so used + cache + free adds up to the total.
    const memCache = Math.max(0, available - (mem.MemFree ?? 0));

    const interfaces = parseNetDev(netdev);
    const physical = await this.physicalInterfaces(interfaces.map((i) => i.name));
    let rx = 0;
    let tx = 0;
    for (const i of interfaces) {
      if (!physical.has(i.name)) continue;
      rx += i.rx;
      tx += i.tx;
    }
    const netSeconds = this.prevNet ? (now - this.prevNet.at) / 1000 : 0;
    const netRx = netSeconds > 0 ? Math.max(0, (rx - (this.prevNet?.rx ?? rx)) / netSeconds) : 0;
    const netTx = netSeconds > 0 ? Math.max(0, (tx - (this.prevNet?.tx ?? tx)) / netSeconds) : 0;
    this.prevNet = { rx, tx, at: now };

    const disk = parseDiskstats(diskstats);
    const diskSeconds = this.prevDisk ? (now - this.prevDisk.at) / 1000 : 0;
    const diskRead =
      diskSeconds > 0 ? Math.max(0, (disk.read - (this.prevDisk?.read ?? 0)) / diskSeconds) : 0;
    const diskWrite =
      diskSeconds > 0 ? Math.max(0, (disk.write - (this.prevDisk?.write ?? 0)) / diskSeconds) : 0;
    this.prevDisk = { ...disk, at: now };

    const load = loadavg.split(" ").slice(0, 3).map(Number) as [number, number, number];

    return {
      t: now,
      cpu: cpuPercent(prevCpu?.all, cpu.all),
      cores: cpu.cores.map((core, i) => cpuPercent(prevCpu?.cores[i], core)),
      load,
      memUsed,
      memCache,
      memTotal,
      swapUsed: Math.max(0, (mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0)),
      swapTotal: mem.SwapTotal ?? 0,
      netRx,
      netTx,
      diskRead,
      diskWrite,
      temp,
    };
  }

  async filesystems(): Promise<FsUsage[]> {
    const table = await readOr("/proc/self/mounts", "");
    let entries = parseMounts(table, this.root);
    if (this.mounts?.length) {
      const wanted = new Set(this.mounts);
      entries = entries.filter((entry) => wanted.has(entry.mount));
    }
    return measureUsage(entries, (entry) => this.root + entry.mount);
  }
}

/** Measures each mount, the root first and then the largest, leaving out any that cannot be read. */
export async function measureUsage(
  entries: MountEntry[],
  pathOf: (entry: MountEntry) => string,
): Promise<FsUsage[]> {
  const usage = await Promise.all(
    entries.map(async (entry): Promise<FsUsage | null> => {
      try {
        const s = await statfs(pathOf(entry));
        const total = s.blocks * s.bsize;
        if (total <= 0) return null;
        return {
          device: entry.device,
          mount: entry.mount,
          type: entry.type,
          total,
          used: (s.blocks - s.bfree) * s.bsize,
          avail: s.bavail * s.bsize,
        };
      } catch {
        return null;
      }
    }),
  );
  return usage
    .filter((u): u is FsUsage => u !== null)
    .sort((a, b) => (a.mount === "/" ? -1 : b.mount === "/" ? 1 : b.total - a.total))
    .slice(0, 8);
}
