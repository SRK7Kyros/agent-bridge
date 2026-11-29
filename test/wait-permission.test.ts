import { afterEach, describe, expect, test } from "bun:test";
import { waitForIdle } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import type { HostConfig } from "../src/config.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Captured = { method: string; path: string; body: unknown };

const host = (permission?: "none" | "once" | "always" | "reject"): HostConfig => ({
  agent: {
    enabled: true,
    baseUrl: "http://peer.test",
    username: "opencode",
    password: "pw",
    permission,
  },
});

function stubFetch(handler: (c: Captured) => Response) {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const captured: Captured = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(captured);
    return handler(captured);
  }) as typeof fetch;
  return calls;
}

const ask = {
  id: "per_1",
  sessionID: "ses_1",
  action: "external_directory",
  resources: ["/home/opc/*"],
  save: ["/home/opc/*"],
};

afterEach(() => {
  globalThis.fetch = fetch;
});

describe("wait answers permission asks", () => {
  test("always policy replies once and reports what it approved", async () => {
    const calls = stubFetch((c) => {
      if (c.path.endsWith("/permission") && c.method === "GET") {
        return new Response(JSON.stringify({ data: [ask] }));
      }
      if (c.path.endsWith("/reply")) return new Response("");
      return new Response("");
    });

    const result = await waitForIdle(host("always"), "ses_1", 5_000);

    expect(result.state).toBe("idle");
    expect(result.answered).toEqual([
      { id: "per_1", action: "external_directory", resources: ["/home/opc/*"], decision: "always" },
    ]);
    const reply = calls.find((c) => c.path.endsWith("/reply"));
    expect(reply?.body).toEqual({ decision: "always" });
  });

  test("reject policy denies the ask", async () => {
    const calls = stubFetch((c) =>
      c.method === "GET" ? new Response(JSON.stringify({ data: [ask] })) : new Response(""),
    );

    const result = await waitForIdle(host("reject"), "ses_1", 5_000);

    expect(result.answered[0]?.decision).toBe("reject");
    expect(calls.find((c) => c.path.endsWith("/reply"))?.body).toEqual({ decision: "reject" });
  });

  test("none policy leaves the ask untouched", async () => {
    const calls = stubFetch(() => new Response(""));

    const result = await waitForIdle(host("none"), "ses_1", 5_000);

    expect(result.state).toBe("idle");
    expect(result.answered).toEqual([]);
    expect(calls.some((c) => c.path.endsWith("/permission"))).toBe(false);
  });

  test("a peer without the permission route still waits normally", async () => {
    const calls = stubFetch((c) =>
      c.method === "GET" ? new Response("not found", { status: 404 }) : new Response(""),
    );

    const result = await waitForIdle(host("always"), "ses_1", 5_000);

    expect(result.state).toBe("idle");
    expect(result.answered).toEqual([]);
    expect(calls.some((c) => c.path.endsWith("/reply"))).toBe(false);
  });

  test("a failing reply does not stop the wait", async () => {
    stubFetch((c) => {
      if (c.path.endsWith("/permission") && c.method === "GET") {
        return new Response(JSON.stringify({ data: [ask] }));
      }
      if (c.path.endsWith("/reply")) return new Response("gone", { status: 404 });
      return new Response("");
    });

    const result = await waitForIdle(host("always"), "ses_1", 5_000);

    expect(result.state).toBe("idle");
    expect(result.answered).toEqual([]);
  });
});

describe("permission policy validation", () => {
  const write = (permission: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-"));
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        self: { name: "here" },
        hosts: { peer: { agent: { enabled: true, baseUrl: "http://peer.test", permission } } },
      }),
    );
    return path;
  };

  test("accepts a known policy", () => {
    expect(() => loadConfig(write("always"))).not.toThrow();
  });

  test("refuses a typo", () => {
    expect(() => loadConfig(write("alway"))).toThrow(/agent\.permission/);
  });
});
