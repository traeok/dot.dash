import { describe, expect, test } from "bun:test";
import {
  cpuPercent,
  parseDiskstats,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseStat,
} from "../src/server/system";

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
