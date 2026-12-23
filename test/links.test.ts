import { describe, expect, test } from "bun:test";
import { containerLink, serviceLink } from "../src/client/lib/status";
import { isIncompleteLink, isUnsafeLink } from "../src/shared/links";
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

describe("isIncompleteLink", () => {
  test("a host and a port with the http:// left off is incomplete", () => {
    for (const url of [
      "localhost:8080",
      "nas.lan:8080",
      "nas.lan:8080/path",
      "nas:32400/web",
      "localhost:8080/",
      "localhost:8080?tab=1",
      "localhost:8080#top",
      "LOCALHOST:8080",
      // A name with a dot in it is a host, whatever it starts with.
      "tel.lan:8080",
    ]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, true]);
    }
  });

  test("so is http: or https: without the two slashes", () => {
    for (const url of ["http:host", "https:/host", "http:nas.lan:8080", "HTTP:host", "https:"]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, true]);
    }
  });

  // A scheme starts with a letter, so these are no address at all. A browser takes them for a
  // path on the dashboard's own address.
  test("so is a host and a port whose host could never be a scheme", () => {
    for (const url of [
      "192.168.1.20:8080",
      "192.168.1.20:8080/web",
      "192.168.1.20:8080?tab=1",
      "192.168.1.20:8080#top",
      "3dprinter:8080",
      "[::1]:8080",
      "[fe80::1]:8080/x",
      "[FE80::1]:8080",
      // Read the way a browser reads it.
      " 192.168.1.20:8080 ",
      "[::1]:8080\n",
      "192.168.1.20:80\t80",
    ]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, true]);
    }
  });

  test("it is read the way a browser reads it, without the spaces around it or the tabs in it", () => {
    for (const url of [" localhost:8080", "localhost:8080\n", "local\thost:8080", " http:host"]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, true]);
    }
  });

  test("a whole address is not, nor is an app link", () => {
    for (const url of [
      ...KEPT,
      "http://localhost:8080",
      "HTTPS://app.example",
      "tg://resolve?domain=x",
      "obsidian://open?vault=notes",
      // More than a port follows the colon.
      "app:8080:x",
      "app:8080x",
      "app:open",
    ]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, false]);
    }
  });

  // `tel:5551234` reads like a host and a port. These two schemes are known by name.
  test("a phone number after tel: or sms: is not a port", () => {
    for (const url of ["tel:5551234", "sms:5551234", "TEL:5551234", "tel:911", "tel:+15551234"]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, false]);
    }
  });

  test("a value that has no colon, or that is not an address at all, is left alone", () => {
    for (const url of ["", "/grafana", "nas.lan", "localhost"]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, false]);
    }
  });

  test("an IP address is left alone when it has no port, more than a port after it, or its http://", () => {
    for (const url of [
      "192.168.1.20",
      "[::1]",
      "192.168.1.20:8080x",
      "192.168.1.20:8080:x",
      "[::1]:8080x",
      "http://192.168.1.20:8080",
      "http://[::1]:8080/x",
    ]) {
      expect([url, isIncompleteLink(url)]).toEqual([url, false]);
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
