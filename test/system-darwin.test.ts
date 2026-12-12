import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DarwinSystemReader,
  MacmonTemp,
  parseHardwarePorts,
  parseIoregDisks,
  parseMacMounts,
  parseNetstatIbn,
  parseSwapUsage,
  parseVmStat,
} from "../src/server/system-darwin";

// Captured on a Mac Studio running macOS 27, trimmed, with addresses replaced.

test("parseVmStat matches Activity Monitor's used and cached memory", () => {
  const text = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  4283941.
Pages active:                                5277329.
Pages inactive:                              5373626.
Pages speculative:                            104298.
Pages wired down:                             645353.
Pages purgeable:                               97760.
"Translation faults":                    87578551604.
File-backed pages:                           5035088.
Anonymous pages:                             5720165.
Pages stored in compressor:                  1491978.
Pages occupied by compressor:                1039198.
`;
  expect(parseVmStat(text)).toEqual({
    used: (5720165 - 97760 + 645353 + 1039198) * 16384,
    cache: (5035088 + 97760) * 16384,
  });
});

describe("parseSwapUsage", () => {
  test("reads the total and what is used", () => {
    const text = "total = 56320.00M  used = 55904.25M  free = 415.75M  (encrypted)\n";
    expect(parseSwapUsage(text)).toEqual({
      total: 56320 * 1024 ** 2,
      used: 55904.25 * 1024 ** 2,
    });
  });

  test("is zero when there is nothing to read", () => {
    expect(parseSwapUsage("")).toEqual({ total: 0, used: 0 });
  });
});

test("parseNetstatIbn takes one row per interface, with or without a hardware address", () => {
  const text = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                      139233729     0 71342602778 139233729     0 71342602778     0
lo0        16384 127           127.0.0.1       139233729     - 71342602778 139233729     - 71342602778     -
gif0*      1280  <Link#2>                             0     0          0        0     0          0     0
en1        1500  <Link#23>   02:00:00:00:00:01 1898176279     0 2518886349061 1105546661     0 321163245162     0
en1        1500  192.0.2         192.0.2.10    1898176279     - 2518886349061 1105546661     - 321163245162     -
`;
  expect(parseNetstatIbn(text)).toEqual([
    { name: "lo0", rx: 71342602778, tx: 71342602778 },
    { name: "gif0", rx: 0, tx: 0 },
    { name: "en1", rx: 2518886349061, tx: 321163245162 },
  ]);
});

test("parseHardwarePorts keeps real ports and leaves out the bridge over them", () => {
  const text = `
Hardware Port: Ethernet
Device: en0
Ethernet Address: 02:00:00:00:00:00

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 02:00:00:00:00:02

Hardware Port: Wi-Fi
Device: en1
Ethernet Address: 02:00:00:00:00:01

Hardware Port: Thunderbolt 1
Device: en2
Ethernet Address: 02:00:00:00:00:02

VLAN Configurations
===================
`;
  expect(parseHardwarePorts(text)).toEqual(["en0", "en1", "en2"]);
});

test("parseIoregDisks sums drives and skips mounted disk images", () => {
  const text = `+-o NS_01@1  <class IOEmbeddedNVMeBlockDevice, id 0x1000011cb, registered>
  | {
  |   "Protocol Characteristics" = {"Physical Interconnect"="Apple Fabric","Physical Interconnect Location"="Internal"}
  | }
  +-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x1000011cd, registered>
      {
        "Statistics" = {"Operations (Write)"=3,"Bytes (Read)"=1179455320649728,"Errors (Write)"=0,"Bytes (Write)"=10433840009216,"Operations (Read)"=1}
      }

+-o IONVMeBlockStorageDevice@1  <class IONVMeBlockStorageDevice, id 0x1000012a9, registered>
  | {
  |   "Protocol Characteristics" = {"Physical Interconnect"="PCI-Express","Physical Interconnect Location"="External"}
  | }
  +-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x1000012aa, registered>
      {
        "Statistics" = {"Bytes (Read)"=1000,"Bytes (Write)"=2000}
      }

+-o AppleDiskImageDevice@4  <class AppleDiskImageDevice, id 0x10008afc6, registered>
  | {
  |   "Protocol Characteristics" = {"Physical Interconnect"="Virtual Interface","Physical Interconnect Location"="File"}
  | }
  +-o DIDeviceIOUserClient  <class DIDeviceIOUserClient, id 0x10008afe4>
  +-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x10008afe5, registered>
      {
        "Statistics" = {"Bytes (Read)"=7100754944,"Bytes (Write)"=5}
      }
`;
  expect(parseIoregDisks(text)).toEqual({
    read: 1179455320649728 + 1000,
    write: 10433840009216 + 2000,
  });
});

describe("parseMacMounts", () => {
  const table = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk7s1 on /Volumes/Media (apfs, local, nodev, nosuid, journaled, noowners)
/dev/disk7s2 on /Volumes/Media Archive (apfs, local, nodev, nosuid, journaled, noowners)
/dev/disk5s1 on /Library/Developer/CoreSimulator/Volumes/watchOS (apfs, sealed, local, read-only, nobrowse)
/dev/disk18s1 on /Volumes/Some Installer (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by me)
//me@nas.lan/share on /Volumes/share (smbfs, nodev, nosuid, mounted by me)
`;

  test("shows the data volume as /, then external disks and shares, once per container", () => {
    expect(parseMacMounts(table).map(({ mount, path }) => [mount, path])).toEqual([
      ["/", "/System/Volumes/Data"],
      ["/Volumes/Media", "/Volumes/Media"],
      ["/Volumes/share", "/Volumes/share"],
    ]);
  });

  test("shows exactly what is asked for, even what would be left out", () => {
    const wanted = ["/", "/Volumes/Media Archive", "/Volumes/Some Installer"];
    expect(parseMacMounts(table, wanted).map((m) => m.mount)).toEqual(wanted);
  });

  test("falls back to / where there is no separate data volume", () => {
    const old = "/dev/disk1s1 on / (apfs, local, read-only, journaled)\n";
    expect(parseMacMounts(old).map((m) => m.mount)).toEqual(["/"]);
  });
});

describe("MacmonTemp", () => {
  test("is null without macmon", () => {
    expect(new MacmonTemp(() => null).read()).toBeNull();
  });

  test("reads the average from a running macmon, and forgets it once stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dotdash-macmon-"));
    const fake = join(dir, "macmon");
    writeFileSync(
      fake,
      `#!/bin/sh\necho '{"temp":{"cpu_temp_avg":43.73614,"gpu_temp_avg":36.9}}'\nexec sleep 30\n`,
    );
    chmodSync(fake, 0o755);
    const temp = new MacmonTemp(() => fake);
    try {
      temp.read();
      for (let i = 0; i < 100 && temp.read() === null; i++) await Bun.sleep(20);
      expect(temp.read()).toBe(43.7);
      expect(temp.read(Date.now() + 20_000)).toBeNull();
    } finally {
      temp.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.if(process.platform === "darwin")("reads this Mac", async () => {
  const reader = new DarwinSystemReader();
  try {
    await reader.sample();
    await Bun.sleep(300);
    const sample = await reader.sample();
    expect(sample.cores.length).toBeGreaterThan(0);
    expect(sample.cpu).toBeGreaterThan(0);
    expect(sample.cpu).toBeLessThanOrEqual(100);
    expect(sample.memUsed).toBeGreaterThan(0);
    expect(sample.memUsed + sample.memCache).toBeLessThanOrEqual(sample.memTotal);

    const info = await reader.info();
    expect(info.os).toMatch(/^macOS \d+/);
    expect(info.bootTime).toBeLessThan(Date.now());
    expect((await reader.filesystems())[0]?.mount).toBe("/");
  } finally {
    reader.stop();
  }
});
