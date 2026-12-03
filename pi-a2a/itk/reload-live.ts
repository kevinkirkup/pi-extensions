/**
 * Live E2E for issue #53: a REAL Pi host session running the REAL pi-a2a
 * extension against a REAL a2a-switchboard, driven through the exact sequence
 * `/reload` performs (session.reload() → session_shutdown{reason:"reload"} on
 * the old runner, session_start{reason:"reload"} on the rebuilt one).
 *
 * Proves: an approved peer keeps its `accepted` admission state and its reverse
 * channel reopens with no manual re-approval.
 *
 * Run: AGW_DATA_DIR=<gw data dir> E2E_GW_LOG=<gw stdout log> \
 *        npx tsx itk/reload-live.ts <gatewayUrl> <gatewayToken> <adminPassword>
 *
 * Both env vars are REQUIRED: AGW_DATA_DIR locates the switchboard's state.json
 * (admission state), E2E_GW_LOG its stdout (counts `channel open: <peer>` lines
 * for the channel-reopen assertion). Missing either aborts up front — guessing
 * a default would report a false FAIL with the fix in place.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const [, , GW_URL, GW_TOKEN, ADMIN_PW] = process.argv;
const GW = GW_URL!.replace(/\/+$/, "");
const PEER = `e2e-reload-${process.pid}`;

// Fail fast: the channel-reopen leg is unmeasurable without the gateway log, and
// admission state needs its data dir. A silent 0 here reads as "NOT reopened"
// and reports a false FAIL against a working fix.
const GW_DATA_DIR = process.env.AGW_DATA_DIR;
const GW_LOG = process.env.E2E_GW_LOG;
for (const [name, val, hint] of [
  ["AGW_DATA_DIR", GW_DATA_DIR, "the switchboard's AGW_DATA_DIR (holds state.json)"],
  ["E2E_GW_LOG", GW_LOG, "the switchboard's stdout log (counts `channel open:` lines)"],
] as const) {
  if (!val) throw new Error(`${name} is required — point it at ${hint}`);
  if (!fs.existsSync(val)) throw new Error(`${name}=${val} does not exist`);
}

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-a2a-live-"));
// One dir per run; sweep it on exit so repeated runs don't litter the tmp dir.
process.on("exit", () => {
  try {
    fs.rmSync(agentDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.A2A_SERVER_ENABLED = "true";
process.env.A2A_PORT = "0"; // ephemeral: the reload re-binds a different port (PATCH re-sends url)
process.env.A2A_AGENT_NAME = PEER;
process.env.A2A_GATEWAY_URL = GW;
process.env.A2A_GATEWAY_TOKEN = GW_TOKEN!;

const sdk = await import("@earendil-works/pi-coding-agent");
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, getAgentDir } = sdk;

const log = (m: string) => process.stderr.write(m + "\n");

// E2E_DEBUG=1 → log every outbound HTTP the extension performs (method + path).
if (process.env.E2E_DEBUG) {
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = (input: any, init?: any) => {
    const u = String(input);
    process.stderr.write(`   [http] ${init?.method ?? "GET"} ${u.replace(/^https?:\/\/[^/]+/, "")}\n`);
    return realFetch(input, init);
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const extensionPath = path.resolve(import.meta.dirname, "../extensions/index.ts");

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  noExtensions: true, // only pi-a2a below — the rest of the toolchain is noise here
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  additionalExtensionPaths: [extensionPath],
});
await loader.reload();
const exts = loader.getExtensions();
if (!exts.extensions.some((e) => e.path.includes("pi-a2a"))) {
  throw new Error(`pi-a2a not loaded; got ${exts.extensions.map((e) => e.path).join(", ")}`);
}

const { session } = await createAgentSession({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  sessionManager: SessionManager.inMemory(),
  resourceLoader: loader,
  noTools: "all",
});

// Providing a uiContext flips ctx.hasUI true → the extension treats this as a
// HOST session and owns its inbound server (children have hasUI=false). It must
// be a PLAIN object: the SDK spreads the ui context, which drops Proxy traps.
const ui = {
  notify: (m: string) => log(`  [notify] ${m}`),
  select: async () => undefined,
  confirm: async () => false,
  input: async () => undefined,
  editor: async () => undefined,
  setStatus: () => {},
  setWorkingMessage: () => {},
  custom: async () => undefined,
} as never;
await session.bindExtensions({ uiContext: ui, mode: "tui" } as never);
log(`host session up · peer=${PEER} · ext=pi-a2a · agentDir=${agentDir}`);

let cachedCookie: string | null = null;
/** Admin session cookie — only the accept action needs it (logged in ONCE: the
 *  /api/login limiter allows 5 attempts/minute per IP). */
async function adminCookie(): Promise<string> {
  if (cachedCookie) return cachedCookie;
  const r = await fetch(`${GW}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: ADMIN_PW }),
  });
  if (!r.ok) throw new Error(`admin login failed: HTTP ${r.status} ${await r.text()}`);
  const c = (r.headers.getSetCookie?.() ?? []).map((v) => v.split(";")[0]).join("; ");
  if (!c) throw new Error("admin login returned no cookie");
  cachedCookie = c;
  return c;
}

/** Server-side truth straight from the switchboard's persisted state (state.json)
 *  — no admin login, so the 5/min login limiter and the 20/min /register budget
 *  are never contended. Pending peers are invisible in agent.json (accepted only). */
async function state(): Promise<string> {
  const file = path.join(GW_DATA_DIR!, "state.json");
  const j: any = JSON.parse(fs.readFileSync(file, "utf8"));
  const mine = (j.peers ?? []).find((p: any) => String(p.name).startsWith(PEER));
  return mine ? `${mine.name}: ${mine.state}` : "ABSENT";
}

async function until(label: string, pred: (s: string) => boolean, ms = 25000): Promise<string> {
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    last = await state();
    if (pred(last)) return last;
    await wait(1200);
  }
  throw new Error(`${label} timed out; last=${last}`);
}

const readLog = () => fs.readFileSync(GW_LOG!, "utf8");

/** Count OUR peer's reverse-channel opens in the switchboard log. */
const channelOpens = () =>
  readLog().split("\n").filter((l) => l.includes(`channel open: ${PEER}`)).length;

// 1 ── register
const s1 = await until("registration", (s) => s !== "ABSENT");
log(`1. registered      → ${s1}`);

// 2 ── operator approves in the switchboard
const name = s1.split(":")[0]!.trim();
const ck = await adminCookie();
const acc = await fetch(`${GW}/api/peers/${encodeURIComponent(name)}/accept`, {
  method: "POST",
  headers: { cookie: ck },
});
log(`2. operator accept → HTTP ${acc.status}`);
await until("accepted", (s) => s.endsWith(": accepted"));
const opensBefore = channelOpens();
log(`   approved        → ${await state()} · channel opens so far: ${opensBefore}`);

// 3 ── the actual /reload (the quit/new/resume/fork legs still deregistering is
// covered by test/reload-shutdown.test.ts — those reasons never reach this path)
log(`3. session.reload() …`);
await session.reload();
log(`   reload returned, new session_start fired`);

// 4 ── did the approval survive, and did the reverse channel come back?
const s4 = await until("post-reload state", (s) => s !== "ABSENT", 30000);
await wait(2500); // let the register + channel open land
const s4final = await state();
const opensAfter = channelOpens();
const survived = s4final.endsWith(": accepted");
const channelBack = opensAfter > opensBefore;

log(`4. after reload    → ${s4final}`);
log(`   channel opens    → ${opensBefore} → ${opensAfter} ${channelBack ? "(reopened)" : "(NOT reopened)"}`);
log(
  survived && channelBack
    ? "RESULT: PASS — approval survived the reload; reverse channel reopened with no re-approval"
    : `RESULT: FAIL — survived=${survived} channelBack=${channelBack}`,
);
process.exit(survived && channelBack ? 0 : 1);
