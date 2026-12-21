import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  cpuPercent,
  LinuxSystemReader,
  NvidiaSmi,
  parseDiskstats,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseNvidiaSmi,
  parseStat,
} from "../src/server/system";
import type { GpuReading } from "../src/shared/types";

describe("parseStat", () => {
  const text = [
    "cpu  100 0 50 800 50 0 0 0 0 0",
    "cpu0 60 0 20 400 20 0 0 0 0 0",
    "cpu1 40 0 30 400 30 0 0 0 0 0",
    "intr 12345",
    "ctxt 999",
  ].join("\n");

  test("separates the aggregate line from the cores", () => {
    const { all, cores } = parseStat(text);
    expect(all).toEqual({ idle: 850, total: 1000 });
    expect(cores).toHaveLength(2);
    expect(cores[0]).toEqual({ idle: 420, total: 500 });
  });

  test("counts iowait as idle and leaves guest time out of the total", () => {
    const { all } = parseStat("cpu  10 0 10 70 10 0 0 0 5 5\n");
    expect(all).toEqual({ idle: 80, total: 100 });
  });
});

describe("cpuPercent", () => {
  test("is the busy share of the time that passed", () => {
    expect(cpuPercent({ idle: 800, total: 1000 }, { idle: 850, total: 1200 })).toBe(75);
  });

  test("is zero without a previous reading or when no time passed", () => {
    expect(cpuPercent(undefined, { idle: 1, total: 2 })).toBe(0);
    expect(cpuPercent({ idle: 1, total: 2 }, { idle: 1, total: 2 })).toBe(0);
  });

  test("stays within 0 to 100 when counters jitter", () => {
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 90, total: 205 })).toBe(100);
  });
});

test("parseMeminfo converts kB to bytes", () => {
  const info = parseMeminfo(
    "MemTotal:       16384 kB\nMemAvailable:    8192 kB\nHugePages_Total:   3\n",
  );
  expect(info.MemTotal).toBe(16384 * 1024);
  expect(info.MemAvailable).toBe(8192 * 1024);
});

test("parseNetDev reads received and sent bytes per interface", () => {
  const text = [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo:    1000      10    0    0    0     0          0         0     1000      10    0    0    0     0       0          0",
    "enp5s0: 5000000    4000    0    0    0     0          0         0  2500000    3000    0    0    0     0       0          0",
  ].join("\n");
  expect(parseNetDev(text)).toEqual([
    { name: "lo", rx: 1000, tx: 1000 },
    { name: "enp5s0", rx: 5_000_000, tx: 2_500_000 },
  ]);
});

test("parseDiskstats sums whole disks and skips partitions and loop devices", () => {
  const text = [
    " 259       0 nvme0n1 100 0 2000 0 50 0 1000 0 0 0 0",
    " 259       1 nvme0n1p1 90 0 1800 0 40 0 900 0 0 0 0",
    "   8       0 sda 10 0 400 0 5 0 200 0 0 0 0",
    "   7       0 loop0 5 0 100 0 0 0 0 0 0 0 0",
  ].join("\n");
  expect(parseDiskstats(text)).toEqual({ read: 2400 * 512, write: 1200 * 512 });
});

describe("parseMounts", () => {
  const table = [
    "/dev/nvme0n1p2 / btrfs rw,subvol=/@ 0 0",
    "/dev/nvme0n1p2 /home btrfs rw,subvol=/@home 0 0",
    "/dev/nvme0n1p1 /boot vfat rw 0 0",
    "proc /proc proc rw 0 0",
    "tmpfs /run tmpfs rw 0 0",
    "/dev/sdb1 /mnt/My\\040Media ext4 rw 0 0",
    "overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0",
    "nas:/export /mnt/nas nfs4 rw 0 0",
  ].join("\n");

  test("keeps real filesystems, one entry per device, shortest mount first", () => {
    expect(parseMounts(table, "").map((m) => m.mount)).toEqual(["/", "/mnt/My Media", "/mnt/nas"]);
  });

  test("with a host root, keeps only what is under it and reports host paths", () => {
    const inContainer = [
      "overlay / overlay rw 0 0",
      "/dev/sda2 /host ext4 ro 0 0",
      "/dev/sdb1 /host/mnt/media ext4 ro 0 0",
      "/dev/sda2 /config ext4 rw 0 0",
      "/dev/sda2 /etc/hostname ext4 rw 0 0",
    ].join("\n");
    expect(parseMounts(inContainer, "/host").map((m) => m.mount)).toEqual(["/", "/mnt/media"]);
  });
});

// No GPU of any kind was at hand when these were written, so none of the GPU fixtures below
// is captured output. Each one follows a published format, cited beside it, with made-up values.

// nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu
// --format=csv,noheader,nounits. The flags are in NVIDIA's manual,
// https://docs.nvidia.com/deploy/nvidia-smi/index.html ("noheader", "nounits", "-l SEC"); the
// field names and the ", " between values in https://nvidia.custhelp.com/app/answers/detail/a_id/3751;
// MiB for memory and "[N/A]" for a value that cannot be read in output written by nvidia-smi in
// NVIDIA's cloudai, https://github.com/NVIDIA/cloudai/blob/57f9d6d20e444b7c8ff9e66013a94291d2d1ed8a/doc/guides/telemetry.mdx
// and https://github.com/NVIDIA/cloudai/blob/57f9d6d20e444b7c8ff9e66013a94291d2d1ed8a/tests/ref_data/telemetry/node-node01.csv;
// "[Not Supported]" in a comment quoting nvidia-smi's CSV in NVIDIA's gpu-operator,
// https://github.com/NVIDIA/gpu-operator/blob/182539e2d6d6e4b1aec09d83054315f19cf1a84a/internal/certification/k8s/exec.go#L76.
// No source shows a whole line of this exact query, nor what "nounits" leaves of "[N/A]".
const SMI_LINES = [
  "0, NVIDIA GeForce RTX 3060, 37, 2048, 12288, 48",
  "1, Tesla T4, 0, [N/A], [N/A], [Not Supported]",
];

const RTX: GpuReading = {
  name: "NVIDIA GeForce RTX 3060",
  usage: 37,
  memUsed: 2048 * 1024 * 1024,
  memTotal: 12288 * 1024 * 1024,
  temp: 48,
};
const T4: GpuReading = { name: "Tesla T4", usage: 0, memUsed: null, memTotal: null, temp: null };

describe("parseNvidiaSmi", () => {
  test("reads one GPU per line, memory from MiB to bytes", () => {
    expect(SMI_LINES.map(parseNvidiaSmi)).toEqual([
      { index: 0, reading: RTX },
      { index: 1, reading: T4 },
    ]);
  });

  test("a line without a usage, or that is no reading at all, is skipped", () => {
    expect(parseNvidiaSmi("2, Tesla T4, [N/A], 0, 15360, 30")).toBeNull();
    expect(
      parseNvidiaSmi(
        "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.",
      ),
    ).toBeNull();
    expect(parseNvidiaSmi("")).toBeNull();
  });

  test("a name with a comma in it is kept whole", () => {
    expect(parseNvidiaSmi("3, Some GPU, Rev. B, 5, 1, 2, 30")?.reading.name).toBe(
      "Some GPU, Rev. B",
    );
  });
});

describe("NvidiaSmi", () => {
  test("reads nothing, and starts nothing, without nvidia-smi", () => {
    expect(new NvidiaSmi(() => null).read()).toEqual([]);
    const missing = new NvidiaSmi(() => "/nonexistent/nvidia-smi");
    expect(missing.read()).toEqual([]);
    missing.stop();
  });

  test("keeps the latest reading of each GPU from a running nvidia-smi, and forgets it once stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-nvidia-smi-"));
    const fake = join(dir, "nvidia-smi");
    const args = join(dir, "args");
    writeFileSync(
      fake,
      `#!/bin/sh\necho "$@" > '${args}'\nprintf '%s\\n' 'garbage' '${SMI_LINES.join("' '")}'\nexec sleep 30\n`,
    );
    chmodSync(fake, 0o755);
    const smi = new NvidiaSmi(() => fake);
    try {
      smi.read();
      for (let i = 0; i < 100 && smi.read().length < 2; i++) await Bun.sleep(20);
      expect(smi.read()).toEqual([RTX, T4]);
      expect(readFileSync(args, "utf8").trim()).toBe(
        "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits -l 2",
      );
      expect(smi.read(Date.now() + 20_000)).toEqual([]);
    } finally {
      smi.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The amdgpu files under /sys/class/drm/card<N>/device (the path as in
// https://docs.kernel.org/gpu/amdgpu/process-isolation.html):
// - gpu_busy_percent, a whole percentage: https://docs.kernel.org/gpu/amdgpu/thermal.html#busy-percent,
//   printed with "%d\n" in drivers/gpu/drm/amd/pm/amdgpu_pm.c;
// - mem_info_vram_used and mem_info_vram_total, bytes:
//   https://docs.kernel.org/gpu/amdgpu/driver-misc.html#mem-info-vram-used, printed with "%llu\n"
//   in drivers/gpu/drm/amd/amdgpu/amdgpu_vram_mgr.c;
// - hwmon/hwmon<M>/temp1_input, millidegrees Celsius: https://docs.kernel.org/gpu/amdgpu/thermal.html#hwmon-interfaces;
// - vendor, the PCI vendor id: https://docs.kernel.org/PCI/sysfs-pci.html, printed with "0x%04x\n"
//   in drivers/pci/pci-sysfs.c.
// Connectors are named card<N>-<connector> (drivers/gpu/drm/drm_sysfs.c, "card%d-%s").
describe("GPUs under /sys/class/drm", () => {
  function tree(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "dotdash-drm-"));
    for (const [path, text] of Object.entries(files)) {
      const full = join(root, "sys/class/drm", path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    return root;
  }

  const nvidiaSmi = (readings: GpuReading[]) => ({ read: () => readings, stop() {} });

  test("reads every card that says how busy it is, and nothing else", async () => {
    const root = tree({
      version: "drm 1.1.0 20060810\n",
      // An AMD card with every file.
      "card0/device/vendor": "0x1002\n",
      "card0/device/gpu_busy_percent": "37\n",
      "card0/device/mem_info_vram_used": "2147483648\n",
      "card0/device/mem_info_vram_total": "17163091968\n",
      "card0/device/hwmon/hwmon3/temp1_input": "52000\n",
      // A card with the usage only.
      "card1/device/gpu_busy_percent": "4\n",
      // A card without it, as Intel's are: not read.
      "card2/device/vendor": "0x8086\n",
      "card2/device/hwmon/hwmon5/temp1_input": "45000\n",
      // A connector is not a card, even were a file of that name to be found under it.
      "card0-DP-1/device/gpu_busy_percent": "99\n",
      "renderD128/device/gpu_busy_percent": "99\n",
    });
    const reader = new LinuxSystemReader(root, undefined, nvidiaSmi([]));
    try {
      const amd: GpuReading = {
        name: "AMD",
        usage: 37,
        memUsed: 2147483648,
        memTotal: 17163091968,
        temp: 52,
      };
      const bare: GpuReading = { name: null, usage: 4, memUsed: null, memTotal: null, temp: null };
      expect(await reader.gpus()).toEqual([amd, bare]);

      // Each sample reads the files again; the cards are looked for only once.
      writeFileSync(join(root, "sys/class/drm/card0/device/gpu_busy_percent"), "81\n");
      writeFileSync(join(root, "sys/class/drm/card2/device/gpu_busy_percent"), "50\n");
      expect(await reader.gpus()).toEqual([{ ...amd, usage: 81 }, bare]);
    } finally {
      reader.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a machine without any is read as none", async () => {
    const root = tree({ version: "drm 1.1.0 20060810\n", "card0/device/vendor": "0x8086\n" });
    const reader = new LinuxSystemReader(root, undefined, nvidiaSmi([]));
    try {
      expect(await reader.gpus()).toEqual([]);
    } finally {
      reader.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an NVIDIA card that nvidia-smi reports too is listed once, as nvidia-smi has it", async () => {
    const root = tree({
      "card0/device/vendor": "0x10de\n",
      "card0/device/gpu_busy_percent": "35\n",
      "card1/device/vendor": "0x1002\n",
      "card1/device/gpu_busy_percent": "3\n",
    });
    const amd: GpuReading = { name: "AMD", usage: 3, memUsed: null, memTotal: null, temp: null };
    const seen: GpuReading = { ...amd, name: "NVIDIA", usage: 35 };
    try {
      expect(await new LinuxSystemReader(root, undefined, nvidiaSmi([RTX])).gpus()).toEqual([
        amd,
        RTX,
      ]);
      // When nvidia-smi has nothing to say, the card is still shown.
      expect(await new LinuxSystemReader(root, undefined, nvidiaSmi([])).gpus()).toEqual([
        seen,
        amd,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
