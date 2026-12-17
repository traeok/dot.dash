import { describe, expect, test } from "bun:test";
import { containerLink, serviceLink } from "../src/client/lib/status";
import { isUnsafeLink } from "../src/shared/links";
import type { ContainerInfo, MachineState, ServiceState } from "../src/shared/types";

// A browser drops leading spaces and embedded tabs and newlines before it reads the scheme.
const UNSAFE = [
  "javascript:alert(1)",
  "JavaScript:alert(1)",
  " javascript:alert(1)",
  "java\tscript:alert(1)",
  "java\nscript:alert(1)",
  "javascript:document.title='clicked'",
  "data:text/html,x",
  "DATA:text/html,x",
  "vbscript:x",
];

const KEPT = [
  "https://app.example",
  "http://nas.lan:8080/path",
  "obsidian://open",
  "mailto:someone@app.example",
];

describe("isUnsafeLink", () => {
  test("a link that would run script is unsafe, however it is spelled", () => {
    for (const url of UNSAFE) expect([url, isUnsafeLink(url)]).toEqual([url, true]);
  });

  test("web addresses and app links are not", () => {
    for (const url of KEPT) expect([url, isUnsafeLink(url)]).toEqual([url, false]);
  });

  test("a value that is not an absolute address is left alone", () => {
    for (const url of ["", "/grafana", "nas.lan", "javascript", "java script:alert(1)"]) {
      expect([url, isUnsafeLink(url)]).toEqual([url, false]);
    }
  });
});

describe("links in the dashboard", () => {
  const machine = { id: "nas", name: "nas", host: "nas.example" } as MachineState;
  const container = (url: string | null, ports: ContainerInfo["ports"] = []) =>
    ({ name: "app", state: "running", url, ports }) as ContainerInfo;
  const service = (url: string | null) => ({ id: "app", name: "App", url }) as ServiceState;
  const published = [{ host: 8080, container: 80, proto: "tcp" as const }];

  test("a container's address is where its link goes", () => {
    for (const url of KEPT) expect(containerLink(container(url), machine, true)).toBe(url);
    expect(containerLink(container(null), machine, true)).toBeNull();
  });

  // An agent running an older dot.dash passes its labels on unchecked.
  test("a container's address that would run script gives no link", () => {
    for (const url of UNSAFE) {
      expect([url, containerLink(container(url), machine, true)]).toEqual([url, null]);
      expect([url, containerLink(container(url, published), machine, false)]).toEqual([url, null]);
    }
  });

  test("such a container falls back to its published port, as one with no address does", () => {
    for (const url of [...UNSAFE, null]) {
      expect(containerLink(container(url, published), machine, true)).toBe(
        "http://nas.example:8080",
      );
    }
  });

  test("a service's address is where its link goes, unless it would run script", () => {
    for (const url of KEPT) expect(serviceLink(service(url))).toBe(url);
    for (const url of UNSAFE) expect([url, serviceLink(service(url))]).toEqual([url, null]);
    expect(serviceLink(service(null))).toBeNull();
  });
});
