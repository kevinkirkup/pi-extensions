/// Regression test for issue #53: `/reload` fires session_shutdown with
/// reason "reload" and must NOT deregister from the switchboard — the peer's
/// approval lives on the gateway, and the rebuilt session re-attaches via
/// PATCH with the persisted per-peer caller token. Explicit shutdowns
/// (quit/new/resume/fork) keep the old deregistering behavior.
import { describe, it, afterEach } from "mocha";
import { expect } from "chai";
import { makeTempDir } from "./tmp.js";
import a2aExtension from "../index.js";

interface Ctx {
  cwd: string;
  hasUI: boolean;
  mode: string;
  ui: { notify: () => void };
}

/** Minimal pi surface: the handlers under test only touch these. */
function stubPi() {
  const handlers = new Map<string, ((...a: unknown[]) => unknown)[]>();
  const pi = {
    getAllTools: () => [],
    getActiveTools: () => [],
    setActiveTools: () => {},
    registerMessageRenderer: () => {},
    registerTool: () => {},
    registerCommand: () => {},
    on: (event: string, fn: (...a: unknown[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  return { pi, handlers };
}

/** Host ctx (hasUI + a notify sink). Server/gateway config comes from env:
 *  ctx.settings is repo-scope and gets sanitized (gateway stripped). */
function hostCtx(cwd: string): Ctx {
  return {
    cwd,
    hasUI: true,
    mode: "host",
    ui: { notify: () => {} },
  } as Ctx & { settings?: unknown };
}

describe("session_shutdown keeps the switchboard registration on /reload (#53)", () => {
  const savedDir = process.env.PI_CODING_AGENT_DIR;
  const savedEnv = {
    enabled: process.env.A2A_SERVER_ENABLED,
    port: process.env.A2A_PORT,
    gwUrl: process.env.A2A_GATEWAY_URL,
    gwToken: process.env.A2A_GATEWAY_TOKEN,
  };
  const realFetch = globalThis.fetch;
  let calls: Array<{ method: string; url: string }>;

  afterEach(() => {
    globalThis.fetch = realFetch as typeof fetch;
    const restore = (key: string, v: string | undefined) =>
      v === undefined ? delete process.env[key] : (process.env[key] = v);
    if (savedDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedDir;
    restore("A2A_SERVER_ENABLED", savedEnv.enabled);
    restore("A2A_PORT", savedEnv.port);
    restore("A2A_GATEWAY_URL", savedEnv.gwUrl);
    restore("A2A_GATEWAY_TOKEN", savedEnv.gwToken);
  });

  /** Boot a host session with gateway registration enabled and run `shutdown`. */
  async function run(reason: string): Promise<Array<{ method: string; url: string }>> {
    process.env.PI_CODING_AGENT_DIR = makeTempDir("pi-a2a-reload-");
    process.env.A2A_SERVER_ENABLED = "true";
    process.env.A2A_PORT = "0"; // ephemeral — no EADDRINUSE flake on CI
    process.env.A2A_GATEWAY_URL = "http://127.0.0.1:59999";
    process.env.A2A_GATEWAY_TOKEN = "gw-token";
    calls = [];
    // Gateway unreachable: the register attempt is recorded, then fails. Only
    // the DELETE shape matters — a stop-time DELETE means "deregistered".
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      calls.push({ method: init?.method || "GET", url: String(url) });
      throw new Error("gateway unreachable (stubbed)");
    }) as typeof fetch;

    const { pi, handlers } = stubPi();
    a2aExtension(pi as never);
    const ctx = hostCtx(process.cwd());
    for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start", reason: "new" }, ctx);
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({ type: "session_shutdown", reason }, ctx);
    }
    return calls.filter((c) => c.method === "DELETE" && c.url.includes("/register?name="));
  }

  it("reason 'reload' performs no DELETE /register", async () => {
    const deletes = await run("reload");
    expect(deletes, "reload must not deregister: " + JSON.stringify(calls)).to.have.lengthOf(0);
  });

  it("reason 'quit' still deregisters (explicit shutdown unchanged)", async () => {
    const deletes = await run("quit");
    expect(deletes, "quit must deregister: " + JSON.stringify(calls)).to.have.lengthOf(1);
  });
});
