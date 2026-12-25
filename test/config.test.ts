import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, parseConfig, readEnv } from "../src/server/config";

const parse = (source: string, env: Record<string, string | undefined> = {}) =>
  parseConfig(source, "/config", env);

/** Why a config was refused, or "accepted" when it was not. */
const refusal = (source: string) => {
  try {
    parse(source);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  return "accepted";
};

describe("parseConfig", () => {
  test("an empty file gives one local machine and the defaults", () => {
    const config = parse("");
    expect(config.title).toBe("dot.dash");
    expect(config.machines).toEqual([{ id: "local" }]);
    expect(config.sample).toEqual({ interval: 2000, history: 3_600_000 });
    expect(config.containers).toEqual({ hide: [], portLinks: true, overrides: {} });
    expect(config.actions).toEqual({ enabled: true, allow: [] });
    expect(config.services).toEqual([]);
    expect(config.layout).toBeNull();
    expect(config.alerts).toEqual({ offlineAfter: 60_000 });
  });

  test("the example file is valid", async () => {
    const example = await readFile(join(import.meta.dir, "../config/dotdash.example.yaml"), "utf8");
    const config = parse(example);
    expect(config.machines).toHaveLength(1);
  });

  test("the commented examples in the example file are valid once uncommented", async () => {
    const example = await readFile(join(import.meta.dir, "../config/dotdash.example.yaml"), "utf8");
    const services = /^services: \[\]\n((?:#.*\n)+)/m.exec(example)?.[1] ?? "";
    const layout = /^# layout:\n((?:#.*\n)+)/m.exec(example)?.[1] ?? "";
    const uncomment = (block: string) => block.replace(/^# ?/gm, "");
    const config = parse(`services:\n${uncomment(services)}\nlayout:\n${uncomment(layout)}`);
    expect(config.services.map((s) => s.name)).toEqual([
      "Jellyfin",
      "Home Assistant",
      "Router",
      "NAS shares",
    ]);
    expect(config.services[2]).toMatchObject({ insecure: true, interval: 60_000, method: "HEAD" });
    expect(config.layout).toHaveLength(7);
  });

  test("the commented alerts in the example file are valid once uncommented", async () => {
    const example = await readFile(join(import.meta.dir, "../config/dotdash.example.yaml"), "utf8");
    const alerts = /^# alerts:\n((?:#.*\n)+)/m.exec(example)?.[1] ?? "";
    const nas = /^ {2}# - id: nas\n((?: {2}#.*\n)+)/m.exec(example)?.[1] ?? "";
    const uncomment = (block: string) => block.replace(/^( *)# ?/gm, "$1");
    const config = parse(
      `machines:\n  - id: local\n  - id: nas\n${uncomment(nas)}alerts:\n${uncomment(alerts)}`,
      { NAS_AGENT_TOKEN: "x", NTFY_TOKEN: "y" },
    );
    expect(config.alerts).toEqual({
      ntfy: { url: "https://ntfy.tail1234.ts.net", topic: "dotdash", token: "y" },
      link: "https://atlas.tail1234.ts.net",
      offlineAfter: 60_000,
    });
    expect(config.machines[1]?.alerts).toEqual({
      offline: true,
      containers: true,
      mute: ["job-*"],
    });
  });

  test("the ntfy server and the alert link have to be http:// or https:// addresses", () => {
    const withNtfy = (url: string) => `alerts:\n  ntfy:\n    url: "${url}"\n    topic: dotdash\n`;
    const withLink = (url: string) => `alerts:\n  link: "${url}"\n`;
    const message = (source: string) => {
      try {
        parse(source);
      } catch (error) {
        if (error instanceof ConfigError) return error.message;
        throw error;
      }
      return "accepted";
    };

    // Each of these parses as a URL: `localhost:8080` has the scheme `localhost:`.
    for (const url of ["localhost:8080", "ftp://ntfy.example"]) {
      expect(message(withNtfy(url))).toContain("alerts.ntfy.url");
      expect(message(withNtfy(url))).toContain("use an http:// or https:// address");
      expect(message(withLink(url))).toContain("alerts.link");
      expect(message(withLink(url))).toContain("use an http:// or https:// address");
    }

    for (const url of [
      "http://ntfy.example",
      "https://ntfy.example",
      "http://localhost:8080",
      "http://192.168.1.20:8080/ntfy/",
      "HTTPS://ntfy.example",
    ]) {
      expect(parse(withNtfy(url)).alerts.ntfy?.url).toBe(url);
      expect(parse(withLink(url)).alerts.link).toBe(url);
    }
  });

  test("a machine's address and a service's check have to be http:// or https:// addresses", () => {
    const withMachine = (url: string) =>
      `machines:\n  - id: local\n  - id: nas\n    url: "${url}"\n`;
    const withCheck = (url: string) =>
      `services:\n  - name: App\n    url: https://app.example\n    check: "${url}"\n`;

    // `http:nas.example` parses too, as http://nas.example, but only by a browser's leniency.
    for (const url of [
      "localhost:8080",
      "ftp://x.example",
      "javascript:alert(1)",
      "http:nas.example",
    ]) {
      expect(refusal(withMachine(url))).toContain("machines[1].url");
      expect(refusal(withMachine(url))).toContain("use an http:// or https:// address");
      expect(refusal(withCheck(url))).toContain("services[0].check");
      expect(refusal(withCheck(url))).toContain("use an http:// or https:// address");
    }

    for (const url of ["http://nas.lan:7070", "https://nas.example", "http://127.0.0.1:8123/x"]) {
      expect(parse(withMachine(url)).machines[1]?.url).toBe(url);
      expect(parse(withCheck(url)).services[0]?.check).toBe(url);
    }
  });

  test("a service's url has to be http:// or https:// when it is what gets checked", () => {
    const service = (lines: string[]) =>
      `services:\n  - name: App\n${lines.map((line) => `    ${line}\n`).join("")}`;

    for (const url of ["localhost:8080", "ftp://x.example", "javascript:alert(1)"]) {
      const message = refusal(service([`url: "${url}"`]));
      expect(message).toContain("services[0].url");
      expect(message).toContain("an address that is checked has to be http:// or https://");
      expect(message).toContain("set check or tcp");
    }

    for (const url of ["https://app.example", "http://nas.lan:8080/path"]) {
      expect(parse(service([`url: "${url}"`])).services[0]?.url).toBe(url);
    }

    // With a check of its own the url is only where a click goes, so an app link is fine.
    for (const check of ["check: https://app.example/health", "tcp: nas.lan:445"]) {
      const config = parse(service(['url: "obsidian://open"', check]));
      expect(config.services[0]?.url).toBe("obsidian://open");
    }
  });

  test("a link that would run script in the dashboard is refused", () => {
    const service = (url: string, check = "tcp: nas.lan:445") =>
      `services:\n  - name: App\n    url: ${JSON.stringify(url)}\n    ${check}\n`;
    const override = (url: string) =>
      `containers:\n  overrides:\n    app:\n      url: ${JSON.stringify(url)}\n`;

    // A browser drops leading spaces and embedded tabs before it reads the scheme.
    for (const url of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,x",
      "vbscript:x",
    ]) {
      for (const source of [service(url), service(url, "check: https://app.example/health")]) {
        expect(refusal(source)).toContain("services[0].url");
        expect(refusal(source)).toContain("a link cannot be a javascript:, data: or vbscript:");
      }
      expect(refusal(override(url))).toContain("containers.overrides.app.url");
      expect(refusal(override(url))).toContain(
        "a link cannot be a javascript:, data: or vbscript:",
      );
    }

    // Other schemes stay: a link may open an app.
    for (const url of ["https://app.example", "http://nas.lan:8080/path", "obsidian://open"]) {
      expect(parse(service(url)).services[0]?.url).toBe(url);
      expect(parse(override(url)).containers.overrides.app?.url).toBe(url);
    }
  });

  // `localhost:8080` parses as an address: its scheme is `localhost:`. A browser cannot open it.
  test("a link written without its http:// is refused, and the message says what to write", () => {
    const service = (url: string, check = "tcp: nas.lan:445") =>
      `services:\n  - name: App\n    url: ${JSON.stringify(url)}\n    ${check}\n`;
    const override = (url: string) =>
      `containers:\n  overrides:\n    app:\n      url: ${JSON.stringify(url)}\n`;
    const fix = "write the whole address, as in http://localhost:8080";

    for (const url of [
      "localhost:8080",
      "nas.lan:8080",
      "nas.lan:8080/path",
      "nas:32400/web",
      "localhost:8080?tab=1",
      "localhost:8080#top",
      " localhost:8080",
      "http:host",
      "https:/host",
      "HTTP:host",
    ]) {
      for (const source of [service(url), service(url, "check: https://app.example/health")]) {
        expect([url, refusal(source)]).toEqual([url, expect.stringContaining("services[0].url")]);
        expect([url, refusal(source)]).toEqual([url, expect.stringContaining(fix)]);
      }
      expect([url, refusal(override(url))]).toEqual([
        url,
        expect.stringContaining("containers.overrides.app.url"),
      ]);
      expect([url, refusal(override(url))]).toEqual([url, expect.stringContaining(fix)]);
    }

    // A whole address stays, and so does a link that opens an app, writes a mail or dials.
    for (const url of [
      "https://app.example",
      "http://localhost:8080",
      "http://nas.lan:8080/path",
      "obsidian://open",
      "tg://resolve?domain=x",
      "mailto:someone@app.example",
      "tel:5551234",
      "sms:5551234",
    ]) {
      expect(parse(service(url)).services[0]?.url).toBe(url);
      expect(parse(override(url)).containers.overrides.app?.url).toBe(url);
    }

    // A link that would run script keeps the message it had, and gets no advice to add http://.
    for (const url of ["javascript:alert(1)", "javascript:1", "data:text/html,x", "vbscript:x"]) {
      for (const source of [service(url), override(url)]) {
        expect(refusal(source)).toContain("a link cannot be a javascript:, data: or vbscript:");
        expect(refusal(source)).not.toContain(fix);
      }
    }
  });

  // A scheme starts with a letter: `192.168.1.20:8080` does not parse as an address at all.
  test("a link that is no address at all is refused with the same advice", () => {
    const service = (url: string) =>
      `services:\n  - name: App\n    url: ${JSON.stringify(url)}\n    tcp: nas.lan:445\n`;
    const override = (url: string) =>
      `containers:\n  overrides:\n    app:\n      url: ${JSON.stringify(url)}\n`;
    const fix = "write the whole address, as in http://localhost:8080";

    for (const url of ["192.168.1.20:8080", "[::1]:8080", "not an address"]) {
      for (const [source, path] of [
        [service(url), "services[0].url"],
        [override(url), "containers.overrides.app.url"],
      ] as const) {
        const message = refusal(source);
        expect([url, message]).toEqual([url, expect.stringContaining(path)]);
        expect([url, message]).toEqual([url, expect.stringContaining(fix)]);
        // Said once, and not with Zod's own message beside it.
        expect([url, message.split(fix).length - 1]).toEqual([url, 1]);
        expect([url, message.includes("Invalid URL")]).toEqual([url, false]);
      }
    }
  });

  test("durations accept units and are kept within bounds", () => {
    const config = parse("sample:\n  interval: 500ms\n  history: 30m\n");
    expect(config.sample).toEqual({ interval: 1000, history: 1_800_000 });
    expect(() => parse("sample:\n  interval: soon\n")).toThrow(ConfigError);
  });

  test("placeholders are filled from the environment, and a missing one is named", () => {
    const source = [
      "machines:",
      "  - id: local",
      "  - id: nas",
      "    url: https://nas.example",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is the config file's own placeholder syntax
      "    token: ${NAS_TOKEN}",
    ].join("\n");
    expect(parse(source, { NAS_TOKEN: "s3cret" }).machines[1]?.token).toBe("s3cret");
    expect(() => parse(source)).toThrow("NAS_TOKEN");
  });

  test("a layout may place the GPU tile, and only tiles that exist", () => {
    const layout = "layout:\n  - { type: gpu, col: 1, row: 1, w: 4, h: 3 }\n";
    expect(parse(layout).layout).toEqual([{ type: "gpu", col: 1, row: 1, w: 4, h: 3 }]);
    expect(refusal(layout.replace("gpu", "vram"))).toContain("layout[0].type");
  });

  test("unknown keys are refused rather than ignored", () => {
    expect(() => parse("titel: oops\n")).toThrow(ConfigError);
    expect(() => parse("containers:\n  portlinks: false\n")).toThrow(ConfigError);
  });

  test("machines need distinct ids and at most one of them is local", () => {
    expect(() => parse("machines:\n  - id: a\n  - id: a\n    url: https://a.example\n")).toThrow(
      "used twice",
    );
    expect(() => parse("machines:\n  - id: a\n  - id: b\n")).toThrow("Only one machine");
  });

  test("a service needs something to check, and same-named services get distinct ids", () => {
    expect(() => parse("services:\n  - name: Nothing\n")).toThrow(ConfigError);
    const config = parse(
      "services:\n  - name: Web\n    url: https://a.example\n  - name: Web\n    tcp: a.example:443\n",
    );
    expect(config.services.map((s) => s.id)).toEqual(["web", "web-2"]);
  });

  test("allowed logins are compared in lower case", () => {
    expect(parse("actions:\n  allow: [You@Example.com]\n").actions.allow).toEqual([
      "you@example.com",
    ]);
  });

  test("broken YAML is reported as such", () => {
    expect(() => parse("title: [unclosed\n")).toThrow("Not valid YAML");
  });
});

describe("readEnv", () => {
  test("binds to loopback by default", () => {
    const env = readEnv({});
    expect(env.host).toBe("127.0.0.1");
    expect(env.port).toBe(7070);
    expect(env.agentToken).toBeNull();
    expect(env.demo).toBe(false);
    expect(env.trustProxy).toBe(false);
  });

  test("reads the overrides", () => {
    const env = readEnv({
      DOTDASH_HOST_ROOT: "/host/",
      DOTDASH_AGENT_TOKEN: "  abc  ",
      DOTDASH_DEMO: "true",
      DOTDASH_PORT: "8080",
    });
    expect(env.hostRoot).toBe("/host");
    expect(env.agentToken).toBe("abc");
    expect(env.demo).toBe(true);
    expect(env.port).toBe(8080);
  });
});
