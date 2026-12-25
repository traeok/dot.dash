import { describe, expect, spyOn, test } from "bun:test";
import { parseConfig } from "../src/server/config";
import {
  ContainerCollector,
  computeUsage,
  parseHealth,
  parsePorts,
  selfIdFromMountinfo,
} from "../src/server/containers";
import type { DockerClient, DockerListEntry, DockerStats } from "../src/server/docker";

test("parseHealth reads the status line", () => {
  expect(parseHealth("Up 2 hours (healthy)")).toBe("healthy");
  expect(parseHealth("Up 5 minutes (unhealthy)")).toBe("unhealthy");
  expect(parseHealth("Up 3 seconds (health: starting)")).toBe("starting");
  expect(parseHealth("Up 2 hours")).toBeNull();
});

test("parsePorts keeps published ports once, sorted", () => {
  const ports = parsePorts([
    { IP: "0.0.0.0", PrivatePort: 8096, PublicPort: 8096, Type: "tcp" },
    { IP: "::", PrivatePort: 8096, PublicPort: 8096, Type: "tcp" },
    { PrivatePort: 9000, Type: "tcp" },
    { IP: "0.0.0.0", PrivatePort: 53, PublicPort: 53, Type: "udp" },
  ]);
  expect(ports).toEqual([
    { host: 53, container: 53, proto: "udp" },
    { host: 8096, container: 8096, proto: "tcp" },
  ]);
  expect(parsePorts(null)).toEqual([]);
});

describe("computeUsage", () => {
  const reading = (total: number, system: number, rx = 0, tx = 0): DockerStats => ({
    cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system, online_cpus: 4 },
    memory_stats: { usage: 600, limit: 4000, stats: { inactive_file: 100 } },
    networks: { eth0: { rx_bytes: rx, tx_bytes: tx } },
  });

  test("the first reading has memory but no rates yet", () => {
    const usage = computeUsage(reading(1000, 100_000), undefined, 0);
    expect(usage.cpu).toBeNull();
    expect(usage.netRx).toBeNull();
    expect(usage.mem).toBe(500);
    expect(usage.memLimit).toBe(4000);
  });

  test("CPU is the container's share of all cores, the way docker stats shows it", () => {
    const first = computeUsage(reading(1000, 100_000, 0, 0), undefined, 0);
    const second = computeUsage(reading(2000, 104_000, 8000, 2000), first.counters, 2000);
    expect(second.cpu).toBe(100);
    expect(second.netRx).toBe(4000);
    expect(second.netTx).toBe(1000);
  });

  test("a counter that went backwards after a restart gives no reading instead of a negative one", () => {
    const first = computeUsage(reading(5000, 100_000, 9000, 9000), undefined, 0);
    const second = computeUsage(reading(100, 104_000, 10, 10), first.counters, 2000);
    expect(second.cpu).toBeNull();
    expect(second.netRx).toBe(0);
  });

  test("an unlimited container reports no memory limit", () => {
    const stats = reading(1, 1);
    if (stats.memory_stats) stats.memory_stats.limit = 2 ** 63;
    expect(computeUsage(stats, undefined, 0).memLimit).toBeNull();
  });
});

describe("ContainerCollector", () => {
  const entry = (name: string, extra: Partial<DockerListEntry> = {}): DockerListEntry => ({
    Id: name.padEnd(64, "0"),
    Names: [`/${name}`],
    Image: `example/${name}:1`,
    State: "running",
    Status: "Up 2 hours",
    Created: 1_700_000_000,
    Labels: {},
    Ports: [],
    ...extra,
  });

  function collector(entries: DockerListEntry[], yaml: string, self: string | null = null) {
    const calls: string[] = [];
    const docker = {
      list: async () => entries,
      inspect: async (id: string) => {
        calls.push(`inspect ${id.slice(0, 4)}`);
        return { Id: id, RestartCount: 3, State: { StartedAt: "2026-01-02T03:04:05.123456789Z" } };
      },
      stats: async () => ({ memory_stats: { usage: 1000 } }),
    } as unknown as DockerClient;
    const settings = parseConfig(yaml, "/config", {}).containers;
    return { collector: new ContainerCollector(docker, settings, self), calls };
  }

  test("labels describe a container and the config file overrides them", async () => {
    const entries = [
      entry("jellyfin", {
        Labels: {
          "dotdash.name": "Jellyfin",
          "dotdash.url": "https://jellyfin.example",
          "dotdash.group": "Media",
          "com.docker.compose.project": "media",
        },
      }),
      entry("grafana", { Labels: { "dotdash.name": "From label" } }),
    ];
    const { collector: c } = collector(
      entries,
      "containers:\n  overrides:\n    grafana:\n      name: Grafana\n      icon: di:grafana\n",
    );
    const [grafana, jellyfin] = await c.poll();
    expect(grafana).toMatchObject({ name: "grafana", label: "Grafana", icon: "di:grafana" });
    expect(jellyfin).toMatchObject({
      label: "Jellyfin",
      url: "https://jellyfin.example",
      group: "Media",
      project: "media",
      mem: 1000,
      restarts: 3,
      startedAt: Date.parse("2026-01-02T03:04:05.123Z"),
    });
  });

  test("hidden containers are left out by pattern, label or override", async () => {
    const entries = [
      entry("app"),
      entry("app-init"),
      entry("secret", { Labels: { "dotdash.hide": "true" } }),
      entry("watchtower"),
    ];
    const { collector: c } = collector(
      entries,
      'containers:\n  hide: ["*-init"]\n  overrides:\n    watchtower:\n      hide: true\n',
    );
    expect((await c.poll()).map((x) => x.name)).toEqual(["app"]);
  });

  test("a stopped container reports its exit code and no usage, and knows itself", async () => {
    const entries = [
      entry("job", { State: "exited", Status: "Exited (137) 3 hours ago" }),
      entry("me"),
    ];
    const { collector: c } = collector(entries, "", "me".padEnd(64, "0"));
    const [job, me] = await c.poll();
    expect(job).toMatchObject({
      state: "exited",
      exitCode: 137,
      cpu: null,
      mem: null,
      self: false,
    });
    expect(me?.self).toBe(true);
  });

  test("a container is muted by label or override, and the override wins", async () => {
    const entries = [
      entry("labelled", { Labels: { "dotdash.alerts": "false" } }),
      entry("overridden"),
      entry("unmuted", { Labels: { "dotdash.alerts": "false" } }),
      entry("plain"),
    ];
    const { collector: c } = collector(
      entries,
      "containers:\n  overrides:\n    overridden:\n      alerts: false\n    unmuted:\n      alerts: true\n",
    );
    const muted = Object.fromEntries((await c.poll()).map((x) => [x.name, x.muted]));
    expect(muted).toEqual({ labelled: true, overridden: true, unmuted: false, plain: false });
  });

  test("a dotdash.url label that would run script is dropped, with one warning per container", async () => {
    const unsafe = [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,x",
      "vbscript:x",
    ];
    const kept = ["https://app.example", "http://nas.lan:8080/path", "obsidian://open"];
    const published = [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }];
    const entries = [
      ...unsafe.map((url, i) =>
        entry(`unsafe-${i}`, { Labels: { "dotdash.url": url }, Ports: published }),
      ),
      ...kept.map((url, i) => entry(`kept-${i}`, { Labels: { "dotdash.url": url } })),
      entry("overridden", { Labels: { "dotdash.url": "javascript:alert(1)" } }),
    ];
    const { collector: c } = collector(
      entries,
      "containers:\n  overrides:\n    overridden:\n      url: https://app.example\n",
    );

    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line) => void warnings.push(line));
    try {
      const urls = Object.fromEntries((await c.poll()).map((x) => [x.name, x.url]));
      for (const i of unsafe.keys()) expect(urls[`unsafe-${i}`]).toBeNull();
      for (const [i, url] of kept.entries()) expect(urls[`kept-${i}`]).toBe(url);
      expect(urls.overridden).toBe("https://app.example");

      // The published port is still there to link to, as for a container with no label.
      const polled = await c.poll();
      expect(polled.find((x) => x.name === "unsafe-0")?.ports).toEqual([
        { host: 8080, container: 80, proto: "tcp" },
      ]);
      await c.poll();

      // Said once for each container, not on every poll, and never for the one the config overrides.
      expect(warnings).toHaveLength(unsafe.length);
      for (const i of unsafe.keys()) {
        expect(warnings.filter((line) => line.includes(`unsafe-${i}`))).toHaveLength(1);
      }
      expect(warnings.every((line) => line.includes("dotdash.url"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("a dotdash.url label written without its http:// is dropped, with one warning per container", async () => {
    const incomplete = [
      "localhost:8080",
      "nas.lan:8080/path",
      "http:nas.lan",
      "https:/nas.lan",
      "192.168.1.20:8080",
      "3dprinter:8080/web",
      "[::1]:8080",
    ];
    const kept = [
      "https://app.example",
      "http://nas.lan:8080/path",
      "obsidian://open",
      "/grafana",
      "tel:5551234",
    ];
    const published = [{ IP: "0.0.0.0", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }];
    const entries = [
      ...incomplete.map((url, i) =>
        entry(`incomplete-${i}`, { Labels: { "dotdash.url": url }, Ports: published }),
      ),
      ...kept.map((url, i) => entry(`kept-${i}`, { Labels: { "dotdash.url": url } })),
      entry("overridden", { Labels: { "dotdash.url": "localhost:8080" } }),
      // Reads like a host and a port as well.
      entry("unsafe", { Labels: { "dotdash.url": "javascript:1" } }),
    ];
    const { collector: c } = collector(
      entries,
      "containers:\n  overrides:\n    overridden:\n      url: https://app.example\n",
    );
    const fix = "write the whole address, as in http://localhost:8080";

    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((line) => void warnings.push(line));
    try {
      const urls = Object.fromEntries((await c.poll()).map((x) => [x.name, x.url]));
      for (const [i, url] of incomplete.entries()) {
        expect([url, urls[`incomplete-${i}`]]).toEqual([url, null]);
      }
      for (const [i, url] of kept.entries()) expect(urls[`kept-${i}`]).toBe(url);
      expect(urls.overridden).toBe("https://app.example");
      expect(urls.unsafe).toBeNull();

      // The published port is still there to link to, as for a container with no label.
      const polled = await c.poll();
      for (const i of incomplete.keys()) {
        expect(polled.find((x) => x.name === `incomplete-${i}`)?.ports).toEqual([
          { host: 8080, container: 80, proto: "tcp" },
        ]);
      }
      await c.poll();

      // Said once for each container, with the advice the config file gives, not on every poll,
      // and never for the one the config overrides.
      expect(warnings).toHaveLength(incomplete.length + 1);
      for (const i of incomplete.keys()) {
        const said = warnings.filter((line) => line.includes(`on incomplete-${i}:`));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(fix);
      }
      expect(warnings.some((line) => line.includes("overridden"))).toBe(false);
      expect(warnings.every((line) => line.includes("dotdash.url"))).toBe(true);

      // A link that would run script keeps its own warning, without the advice.
      const unsafe = warnings.filter((line) => line.includes("on unsafe:"));
      expect(unsafe).toHaveLength(1);
      expect(unsafe[0]).toContain("a link cannot be a javascript:, data: or vbscript: address");
      expect(unsafe[0]).not.toContain(fix);
    } finally {
      warn.mockRestore();
    }
  });

  test("a container is inspected again only when its state changes", async () => {
    const entries = [entry("app")];
    const { collector: c, calls } = collector(entries, "");
    await c.poll();
    await c.poll();
    expect(calls).toHaveLength(1);
    (entries[0] as DockerListEntry).Status = "Up 2 hours (unhealthy)";
    await c.poll();
    expect(calls).toHaveLength(2);
  });
});

describe("selfIdFromMountinfo", () => {
  const mine = "a".repeat(64);
  const other = "b".repeat(64);

  test("takes the id from the engine's own bind mounts", () => {
    const docker = [
      "2100 2090 0:60 / / rw,relatime - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/X",
      `2110 2100 259:2 /var/lib/docker/containers/${mine}/resolv.conf /etc/resolv.conf rw - ext4 /dev/nvme0n1p2 rw`,
      `2111 2100 259:2 /var/lib/docker/containers/${mine}/hostname /etc/hostname rw - ext4 /dev/nvme0n1p2 rw`,
    ].join("\n");
    expect(selfIdFromMountinfo(docker)).toBe(mine);

    const podman = `900 890 0:44 /containers/overlay-containers/${mine}/userdata/hosts /etc/hosts rw - tmpfs tmpfs rw`;
    expect(selfIdFromMountinfo(podman)).toBe(mine);
  });

  test("is not fooled by other containers seen through the mounted host root", () => {
    const text = [
      `2050 2040 0:70 / /host/var/lib/docker/containers/${other}/mounts/shm rw - tmpfs shm rw`,
      `2051 2040 0:71 / /host/run/user/1000/containers/overlay-containers/${other}/userdata/shm rw - tmpfs shm rw`,
      `2111 2100 259:2 /var/lib/docker/containers/${mine}/hostname /etc/hostname rw - ext4 /dev/nvme0n1p2 rw`,
    ].join("\n");
    expect(selfIdFromMountinfo(text)).toBe(mine);
  });

  test("is null outside a container", () => {
    expect(selfIdFromMountinfo("25 1 259:2 / / rw - ext4 /dev/nvme0n1p2 rw\n")).toBeNull();
  });
});
