import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/server/app";
import { parseConfig, readEnv } from "../src/server/config";
import { Hub } from "../src/server/hub";
import type { DashState } from "../src/shared/types";

const hubs: Hub[] = [];
afterAll(() => {
  for (const hub of hubs) hub.stop();
});

/** A dashboard over the made-up demo machines, so no Docker or network is needed. */
function dashboard(yaml = "", vars: Record<string, string> = {}) {
  const env = readEnv({ DOTDASH_DEMO: "1", DOTDASH_STATIC: "/nonexistent", ...vars });
  const hub = new Hub(parseConfig(yaml, "/nonexistent", {}), env);
  hub.start();
  hubs.push(hub);
  const app = createApp(hub, env);
  const call = (path: string, init: RequestInit = {}, peer: string | null = "127.0.0.1") =>
    app.request(path, init, { peer });
  return { hub, call };
}

const act = { method: "POST", headers: { "x-dotdash": "1" } };

describe("reading", () => {
  const { call } = dashboard();

  test("health answers", async () => {
    const response = await call("/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  test("state carries machines with history, containers and services", async () => {
    const response = await call("/api/state");
    const state = (await response.json()) as DashState;
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(state.demo).toBe(true);
    expect(state.machines.length).toBeGreaterThan(0);
    const machine = state.machines[0];
    expect(machine?.history.t.length).toBeGreaterThan(100);
    expect(machine?.history.cpu).toHaveLength(machine?.history.t.length ?? -1);
    expect(machine?.containers.length).toBeGreaterThan(0);
    expect(state.services.length).toBeGreaterThan(0);
    expect(state.canAct).toBe(true);
  });

  test("the stream opens with a full snapshot", async () => {
    const response = await call("/api/stream");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    let text = "";
    while (reader && !text.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader?.cancel();
    const data = /^data: (.*)$/m.exec(text)?.[1] ?? "{}";
    expect(JSON.parse(data).type).toBe("init");
  });

  test("every response carries the security headers", async () => {
    const response = await call("/api/health");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("unknown endpoints are a JSON 404, not the page", async () => {
    const response = await call("/api/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "No such endpoint" });
  });

  test("without a built client the page says how to get one", async () => {
    const response = await call("/");
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("bun run build");
  });
});

describe("actions", () => {
  async function target(call: ReturnType<typeof dashboard>["call"]) {
    const state = (await (await call("/api/state")).json()) as DashState;
    const machine = state.machines[0];
    const container = machine?.containers.find((c) => c.state === "running" && !c.self);
    return `/api/machines/${machine?.id}/containers/${container?.id}`;
  }

  test("need the custom header, which another site cannot send", async () => {
    const { call } = dashboard();
    const response = await call(`${await target(call)}/restart`, { method: "POST" });
    expect(response.status).toBe(403);
  });

  test("are refused when the browser says the request is cross-site", async () => {
    const { call } = dashboard();
    const response = await call(`${await target(call)}/restart`, {
      method: "POST",
      headers: { "x-dotdash": "1", "sec-fetch-site": "cross-site" },
    });
    expect(response.status).toBe(403);
  });

  test("go through from the dashboard itself", async () => {
    const { call } = dashboard();
    const response = await call(`${await target(call)}/restart`, {
      method: "POST",
      headers: { "x-dotdash": "1", "sec-fetch-site": "same-origin" },
    });
    expect(response.status).toBe(200);
  });

  test("only the known verbs exist", async () => {
    const { call } = dashboard();
    expect((await call(`${await target(call)}/remove`, act)).status).toBe(400);
    expect((await call("/api/machines/atlas/containers/nope/restart", act)).status).toBe(404);
    expect((await call("/api/machines/nope/containers/nope/restart", act)).status).toBe(404);
  });

  test("can be turned off", async () => {
    const { call } = dashboard("actions:\n  enabled: false\n");
    expect(((await (await call("/api/state")).json()) as DashState).canAct).toBe(false);
    expect((await call(`${await target(call)}/restart`, act)).status).toBe(403);
  });
});

describe("who may act", () => {
  const yaml = "actions:\n  allow: [trae@example.com]\n";
  const as = (login: string) => ({ headers: { "tailscale-user-login": login } });
  const canAct = async (response: Response) => ((await response.json()) as DashState).canAct;

  test("an allowed Tailscale login, arriving through the local proxy, may", async () => {
    const { call } = dashboard(yaml);
    const response = await call("/api/state", as("Trae@Example.com"));
    const state = (await response.json()) as DashState;
    expect(state.canAct).toBe(true);
    expect(state.user).toBe("trae@example.com");
  });

  test("anyone else gets a read-only view", async () => {
    const { call } = dashboard(yaml);
    expect(await canAct(await call("/api/state", as("guest@example.com")))).toBe(false);
    expect(await canAct(await call("/api/state"))).toBe(false);
  });

  test("identity headers from a direct connection are not believed", async () => {
    const { call } = dashboard(yaml);
    const response = await call("/api/state", as("trae@example.com"), "100.64.0.7");
    const state = (await response.json()) as DashState;
    expect(state.canAct).toBe(false);
    expect(state.user).toBeNull();
  });

  test("unless the operator says a trusted proxy sits in front", async () => {
    const { call } = dashboard(yaml, { DOTDASH_TRUST_PROXY: "1" });
    expect(await canAct(await call("/api/state", as("trae@example.com"), "172.18.0.2"))).toBe(true);
  });
});

describe("agent endpoints", () => {
  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  test("do not exist until a token is set", async () => {
    const { call } = dashboard();
    expect((await call("/api/agent/state", bearer("anything"))).status).toBe(404);
  });

  test("need the right token", async () => {
    const { call } = dashboard("", { DOTDASH_AGENT_TOKEN: "correct-horse" });
    expect((await call("/api/agent/state")).status).toBe(401);
    expect((await call("/api/agent/state", bearer("wrong"))).status).toBe(401);
    expect((await call("/api/agent/state", bearer("correct-horse-battery"))).status).toBe(401);
    const response = await call("/api/agent/state", bearer("correct-horse"));
    expect(response.status).toBe(200);
    const state = (await response.json()) as { containers: unknown[]; sample: unknown };
    expect(state.containers.length).toBeGreaterThan(0);
    expect(state.sample).toBeTruthy();
  });

  test("respect actions being turned off on that machine", async () => {
    const { call } = dashboard("actions:\n  enabled: false\n", { DOTDASH_AGENT_TOKEN: "t0ken" });
    const response = await call("/api/agent/containers/abc/restart", {
      method: "POST",
      ...bearer("t0ken"),
    });
    expect(response.status).toBe(403);
  });
});

describe("the alert configuration", () => {
  // Made up, and each one distinct, so finding any of them anywhere means it leaked.
  const secret = {
    token: "tk_leakcheck_9f3c2e",
    topic: "leakcheck-topic-7d41",
    host: "leakcheck-ntfy-5b2a.example",
    link: "https://leakcheck-link-83e0.example/board",
    agent: "leakcheck-agent-c6a1",
  };
  const yaml = [
    "alerts:",
    "  ntfy:",
    `    url: https://${secret.host}:8443/base`,
    `    topic: ${secret.topic}`,
    `    token: ${secret.token}`,
    `  link: ${secret.link}`,
    "",
  ].join("\n");

  test("never leaves the server: not in the state, the stream or the agent's answer", async () => {
    // Read as written, so there is something to find if it leaks.
    expect(parseConfig(yaml, "/nonexistent", {}).alerts).toMatchObject({
      ntfy: { url: `https://${secret.host}:8443/base`, topic: secret.topic, token: secret.token },
      link: secret.link,
    });
    const { call } = dashboard(yaml, { DOTDASH_AGENT_TOKEN: secret.agent });

    const state = await (await call("/api/state")).text();

    const stream = await call("/api/stream");
    const reader = stream.body?.getReader();
    let text = "";
    while (reader && !text.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader?.cancel();
    const event = text.slice(0, text.indexOf("\n\n"));
    const init = JSON.parse(/^data: (.*)$/m.exec(event)?.[1] ?? "{}");
    expect(init.type).toBe("init");

    const agent = await call("/api/agent/state", {
      headers: { authorization: `Bearer ${secret.agent}` },
    });
    expect(agent.status).toBe(200);
    const agentState = await agent.text();

    for (const [where, body] of [
      ["/api/state", state],
      ["/api/stream", event],
      ["/api/agent/state", agentState],
    ] as const) {
      const found = Object.entries(secret)
        .filter(([, value]) => body.includes(value))
        .map(([name]) => name);
      expect({ where, found }).toEqual({ where, found: [] });
    }
    expect(Object.keys(JSON.parse(state))).not.toContain("alerts");
    expect(Object.keys(init)).not.toContain("alerts");
    expect(Object.keys(init.state)).not.toContain("alerts");
    expect(Object.keys(JSON.parse(agentState))).not.toContain("alerts");
  });
});
