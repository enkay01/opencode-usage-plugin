import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const logic = require(path.join(ROOT, "gui/logic.js"));
const VERCEL_ENV_NAMES = ["OPENCODE_VERCEL_USAGE_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"] as const;
const NEXUS_ENV_NAMES = ["OPENCODE_NEXUS_FIREWORKS_USAGE_KEY", "FIREWORKS_API_KEY", "NEXUS_GATEWAY_URL"] as const;
const ALL_CLEARED_ENV_NAMES = [...VERCEL_ENV_NAMES, ...NEXUS_ENV_NAMES];
const originalVercelEnv = ALL_CLEARED_ENV_NAMES.map((name) => [name, process.env[name]] as const);
beforeEach(() => {
  for (const name of ALL_CLEARED_ENV_NAMES) delete process.env[name];
});
afterAll(() => {
  for (const [name, value] of originalVercelEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

type FakeNode = { type: string; props: Record<string, any>; children: FakeNode[]; content?: any; name?: string };

// ---- host type check: every ui.* node and prop we build must exist in the app's contract ----
const DTS = "/Applications/OpenCode.app/Contents/Resources/plugin-types/opencode.d.ts";
function loadAllowedProps(): Record<string, Set<string>> | null {
  if (!fs.existsSync(DTS)) return null;
  const src = fs.readFileSync(DTS, "utf8").split(/\r?\n/);
  const ifaces: Record<string, { members: Set<string>; ext: string[] }> = {};
  for (let i = 0; i < src.length; i++) {
    const m = /^(?:declare )?interface (\w+)(?:<[^>]*>)?(?: extends ([\w, <>]+))? \{/.exec(src[i]);
    if (!m) continue;
    const members = new Set<string>();
    let depth = 1;
    for (let j = i + 1; j < src.length && depth > 0; j++) {
      const line = src[j];
      if (depth === 1) {
        const mm = /^    (?:readonly )?["']?([\w-]+)["']?\??\s*[:(]/.exec(line);
        if (mm) members.add(mm[1]);
      }
      for (const ch of line.replace(/\/\/.*$/, "").replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "")) {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
    }
    ifaces[m[1]] = { members, ext: m[2] ? m[2].split(",").map((s) => s.trim().replace(/<.*$/, "")) : [] };
  }
  const resolve = (n: string, seen = new Set<string>()): Set<string> => {
    const f = ifaces[n];
    if (!f || seen.has(n)) return new Set();
    seen.add(n);
    const out = new Set(f.members);
    for (const e of f.ext) for (const k of resolve(e, seen)) out.add(k);
    return out;
  };
  const allowed: Record<string, Set<string>> = {};
  const lib = src.findIndex((l) => /^interface UiLibrary \{/.test(l));
  for (let j = lib + 1; j < src.length && !/^\}/.test(src[j]); j++) {
    const mm = /^    (\w+)\((.*)$/.exec(src[j]);
    if (!mm) continue;
    const set = allowed[mm[1]] || (allowed[mm[1]] = new Set());
    for (const t of mm[2].match(/Ui\w*Props\b/g) || []) for (const k of resolve(t)) set.add(k);
  }
  return allowed;
}
const allowedProps = loadAllowedProps();

function makeUi() {
  const problems: string[] = [];
  const nodes: FakeNode[] = [];
  const pressables: { key?: string; fn: Function }[] = [];
  const isPlain = (v: any) => v && typeof v === "object" && !Array.isArray(v) && !v.__node;
  const normalizeChildren = (args: any[]): any[] => {
    const out: any[] = [];
    const walk = (v: any) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v != null && v !== false) out.push(v);
    };
    walk(args);
    return out;
  };
  const makeNode = (type: string, args: any[]): FakeNode => {
    let props: Record<string, any> = {};
    let children: any[] = [];
    let content: any;
    let name: string | undefined;
    if (type === "text" || type === "shimmer") {
      content = args[0];
      props = isPlain(args[1]) ? args[1] : {};
    } else if (type === "icon") {
      name = args[0];
      props = isPlain(args[1]) ? args[1] : {};
    } else {
      props = isPlain(args[0]) ? args[0] : {};
      if (args.length > 1) children = normalizeChildren(args.slice(1));
    }
    if (allowedProps) {
      if (!allowedProps[type]) problems.push("ui." + type + " does not exist in the host types");
      else {
        for (const k of Object.keys(props)) {
          if (props[k] !== undefined && !allowedProps[type].has(k)) problems.push("ui." + type + ": unknown prop " + k);
        }
      }
    }
    for (const k of ["onPress", "onChange", "onSubmit", "onToggle"]) {
      if (typeof props[k] === "function") pressables.push({ key: props.key, fn: props[k] });
    }
    const node: FakeNode = {
      type,
      props,
      content,
      name,
      children: children.filter((c) => c && c.__node).map((c) => c.__node as FakeNode),
    };
    nodes.push(node);
    return node;
  };
  const ui: any = new Proxy({}, {
    get(_t, rawName) {
      if (typeof rawName !== "string") return undefined;
      if (rawName === "hex") return (c: string) => ({ hex: c });
      if (rawName === "each") return (items: any[], _key: any, _ver: any, build: any) => items.map((item, i) => build(item, i));
      return (...args: any[]) => ({ __node: makeNode(rawName, args) });
    },
  });
  return { ui, problems, nodes, pressables };
}

type Handler = (...args: any[]) => any;
function makeTask() {
  const delayed: { sec: number; fn: Function; cancelled: boolean }[] = [];
  const task = {
    signal: { aborted: false },
    spawn(fn: Handler, ...args: any[]) {
      try {
        const result = fn(...args);
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch (e) {}
      return { cancel() {} };
    },
    delay(sec: number, fn: Handler) {
      const handle = { sec, fn, cancelled: false };
      delayed.push(handle);
      return handle;
    },
    cancel(handle: any) {
      if (handle) handle.cancelled = true;
    },
    wait: async () => 0,
  };
  return { task, delayed };
}

async function flush() {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
}

async function refreshWithGap(host: any) {
  const realNow = Date.now;
  const start = realNow();
  Date.now = () => start + 11_000;
  try {
    host.commands.find((c: any) => c.id === "refresh")!.run();
    await flush();
  } finally {
    Date.now = realNow;
  }
}

type FakeHttpResponse = { ok?: boolean; status?: number; json?: any; text?: string; headers?: Record<string, string>; error?: string } | Error;

function loadGui(options: {
  responses?: Array<{ ok?: boolean; status?: number; json?: any; error?: string } | Error>;
  live?: boolean;
  directory?: string;
  pluginOptions?: Record<string, any>;
  vercelResponses?: FakeHttpResponse[];
  vercelExport?: string | null | Error;
  hostProcess?: boolean;
  platform?: string;
  vercelEnv?: Partial<Record<(typeof VERCEL_ENV_NAMES)[number], string>>;
  nexusResponses?: FakeHttpResponse[];
  nexusExports?: Record<string, string | null>;
  nexusEnv?: Record<string, string>;
  nexusConfigFiles?: Record<string, any>;
  nexusDebugConfigPaths?: string[] | null;
}) {
  const source = fs.readFileSync(path.join(ROOT, "gui/init.js"), "utf8");
  const { ui, problems, pressables } = makeUi();
  const { task, delayed } = makeTask();
  const slots: any[] = [];
  const panels: any[] = [];
  const commands: any[] = [];
  const requests: any[] = [];
  const publishedGo: any[] = [];
  const openedPanels: string[] = [];
  const httpRequests: any[] = [];
  const vercelHttpRequests: any[] = [];
  const nexusHttpRequests: any[] = [];
  const processRequests: any[] = [];
  const vercelProcessRequests: any[] = [];
  const nexusProcessRequests: any[] = [];
  const openedExternal: string[] = [];
  let fireVersion = 0;
  const signal = {
    Version: () => fireVersion,
    Fire: () => { fireVersion++; },
    Connect: () => ({ Disconnect() {} }),
    Once: () => ({ Disconnect() {} }),
    Wait: () => Promise.resolve(),
  };
  const responses = options.responses ? [...options.responses] : [];
  const live = options.live !== false;
  const pluginOptions = options.pluginOptions || {};
  const vercelResponses = options.vercelResponses ? [...options.vercelResponses] : [];
  const nexusResponses = options.nexusResponses ? [...options.nexusResponses] : [];
  let vercelIdx = 0;
  let nexusIdx = 0;
  const services: Record<string, any> = {
    Server: {
      IsLive: () => live,
      EncodeUri: (s: string) => encodeURIComponent(s),
      RequestAsync: async (method: string, url: string, body: any, reqOpts: any) => {
        requests.push({ method, url, body, reqOpts });
        const next = responses.length > 1 ? responses.shift()! : responses[0];
        if (next instanceof Error) throw next;
        return next || { ok: false, status: 500, error: "no fixture" };
      },
      OnEvent: () => signal,
      Connected: signal,
    },
    Models: { SetGoUsage: (go: any) => { publishedGo.push(go); } },
    Composer: { Directory: () => options.directory ?? "/workspace/demo" },
    Sessions: { Routed: () => null },
    Layout: { OpenPanel: (id: string) => { openedPanels.push(id); } },
    Console: { Warn: (msg: string) => problems.push("console.warn: " + msg) },
    Http: {
      FetchAsync: async (request: any) => {
        httpRequests.push(request);
        const isNexus = !String(request.url || "").includes("ai-gateway.vercel.sh");
        if (isNexus) nexusHttpRequests.push(request);
        else vercelHttpRequests.push(request);
        const queue = isNexus ? nexusResponses : vercelResponses;
        const idx = isNexus ? nexusIdx++ : vercelIdx++;
        const next = queue.length ? queue[Math.min(idx, queue.length - 1)] : undefined;
        if (next instanceof Error) throw next;
        if (!next) return { ok: false, status: 500, headers: {}, text: "", error: "no fixture" };
        const status = next.status ?? 200;
        const ok = next.ok !== undefined ? next.ok : status >= 200 && status < 300;
        return {
          ok,
          status,
          headers: next.headers || {},
          text: next.text ?? (next.json !== undefined ? JSON.stringify(next.json) : ""),
          json: next.json,
          error: next.error,
        };
      },
    },
    Process: {
      RunAsync: async (spec: any) => {
        processRequests.push(spec);
        const argText = Array.isArray(spec?.args) ? spec.args.join(" ") : "";
        const isVercelEnvScript =
          (spec?.program === "/bin/sh" || spec?.program === "sh" || spec?.program === "cmd.exe") &&
          !argText.includes("OPENCODE_NEXUS_FIREWORKS_USAGE_KEY");
        const isNexusEnvScript =
          (spec?.program === "/bin/sh" || spec?.program === "sh" || spec?.program === "cmd.exe") &&
          argText.includes("OPENCODE_NEXUS_FIREWORKS_USAGE_KEY");

        if (isVercelEnvScript) {
          vercelProcessRequests.push(spec);
          if (spec.program === "/bin/sh" || spec.program === "sh") {
            const env = options.vercelEnv || {};
            const out = VERCEL_ENV_NAMES.map((name) => env[name] || "").join("\n");
            return { ok: true, code: 0, stdout: out + "\n", stderr: "" };
          }
          const env = options.vercelEnv || {};
          const out = VERCEL_ENV_NAMES.filter((name) => env[name] !== undefined).map((name) => name + "=" + env[name]).join("\r\n");
          return { ok: true, code: 0, stdout: out + "\r\n", stderr: "" };
        }

        if (isNexusEnvScript) {
          nexusProcessRequests.push(spec);
          const env = options.nexusEnv || {};
          if (spec.program === "cmd.exe") {
            const names = ["OPENCODE_NEXUS_FIREWORKS_USAGE_KEY", "FIREWORKS_API_KEY", "NEXUS_GATEWAY_URL", "USERPROFILE"];
            const vals: Record<string, string> = { ...env, USERPROFILE: env.USERPROFILE || "C:\\Users\\tester" };
            const out = names.filter((n) => vals[n] !== undefined).map((n) => n + "=" + vals[n]).join("\r\n");
            return { ok: true, code: 0, stdout: out + "\r\n", stderr: "" };
          }
          const keys = ["OPENCODE_NEXUS_FIREWORKS_USAGE_KEY", "FIREWORKS_API_KEY", "NEXUS_GATEWAY_URL"];
          const lines = keys.map((k) => env[k] || "");
          lines.push(env.HOME || "/home/tester");
          return { ok: true, code: 0, stdout: lines.join("\n") + "\n", stderr: "" };
        }

        if (spec && (spec.program === "cat" || spec.program === "powershell.exe")) {
          nexusProcessRequests.push(spec);
          const p = spec.program === "cat" ? spec.args?.[0] : spec.args?.[spec.args.length - 1];
          const files = options.nexusConfigFiles || {};
          if (p in files) {
            const v = files[p];
            return { ok: true, code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" };
          }
          return { ok: false, code: 1, stdout: "", stderr: "not found" };
        }

        if (Array.isArray(spec?.args) && spec.args.includes("debug") && spec.args.includes("config")) {
          nexusProcessRequests.push(spec);
          if (options.nexusDebugConfigPaths === null) return { ok: false, code: 1, stdout: "", stderr: "unsupported" };
          const paths = options.nexusDebugConfigPaths || [];
          return { ok: true, code: 0, stdout: JSON.stringify(paths.map((path) => ({ type: "document", path }))), stderr: "" };
        }

        if (Array.isArray(spec?.args) && spec.args.includes("auth") && spec.args.includes("export")) {
          const target = spec.args[spec.args.indexOf("export") + 1];
          if (target === "vercel") {
            vercelProcessRequests.push(spec);
            if (options.vercelExport instanceof Error) throw options.vercelExport;
            if (typeof options.vercelExport === "string") {
              return {
                ok: true,
                code: 0,
                stdout: JSON.stringify([{ id: "cred_vercel", integrationID: "vercel", label: "Token Pass", active: true, value: { type: "key", key: options.vercelExport } }]),
                stderr: "",
              };
            }
            return { ok: true, code: 0, stdout: "[]", stderr: "" };
          }
          nexusProcessRequests.push(spec);
          const key = options.nexusExports ? options.nexusExports[target] : undefined;
          if (typeof key === "string" && key) {
            return {
              ok: true,
              code: 0,
              stdout: JSON.stringify([{ id: "cred_nexus", integrationID: target, label: "Nexus", active: true, value: { type: "key", key } }]),
              stderr: "",
            };
          }
          return { ok: true, code: 0, stdout: "[]", stderr: "" };
        }

        return { ok: true, code: 0, stdout: "[]", stderr: "" };
      },
    },
    App: {
      Platform: options.platform || "macos",
      CliCommand: () => ({ program: "opencode", args: [] }),
      PluginOptions: () => pluginOptions,
    },
    System: { OpenExternal: (url: string) => { openedExternal.push(url); } },
  };
  const ctx = {
    options: pluginOptions,
    CreateSignal: () => signal,
    GetService: (name: string) => services[name] || null,
    AddSlot: (spec: any) => { slots.push(spec); return { Withdraw() {} }; },
    AddCommand: (spec: any) => { commands.push(spec); return { Withdraw() {} }; },
    AddPanel: (spec: any) => { panels.push(spec); return { Withdraw() {} }; },
    Disposing: signal,
  };
  const module = { exports: {} };
  const customRequire = (name: string) => {
    if (name === "@opencode/plugin") return { contract: "1.23", defineWindow: (fn: any) => fn };
    if (name === "@opencode/ui") return ui;
    if (name === "./logic") return logic;
    throw new Error("unexpected require " + name);
  };
  const factory = new Function("require", "module", "exports", "task", "process", source);
  factory(customRequire, module, module.exports, task, options.hostProcess === false ? undefined : process);
  (module.exports as (ctx: any) => void)(ctx);
  const dir = options.directory ?? "/workspace/demo";
  const render = (slotId: string, props: Record<string, any> = { directory: dir }) => {
    const slot = slots.find((s) => s.id === slotId || s.at === slotId);
    if (!slot) return null;
    return slot.render(null, props);
  };
  const renderPanel = (props: Record<string, any> = { sessionId: "s1", directory: dir, width: 420, height: 800, active: true, placement: "side" }) => {
    if (!panels[0]) return null;
    return panels[0].render(null, props);
  };
  return {
    slots, panels, commands, requests, publishedGo, openedPanels, problems, pressables, delayed, httpRequests, processRequests,
    vercelHttpRequests, nexusHttpRequests, vercelProcessRequests, nexusProcessRequests, openedExternal,
    render, renderPanel,
    valid: () => [...new Set(problems)],
  };
}

function allNodes(root: any): FakeNode[] {
  if (!root) return [];
  const start = root.__node ? root.__node : root;
  const out: FakeNode[] = [];
  const walk = (n: FakeNode) => {
    if (!n || !n.type) return;
    out.push(n);
    for (const c of n.children || []) walk(c);
  };
  walk(start);
  return out;
}
const circles = (root: any) => allNodes(root).filter((n) => n.type === "progressCircle");
const texts = (root: any) =>
  allNodes(root)
    .filter((n) => n.type === "text" || n.type === "badge")
    .map((n) => (n.type === "badge" ? String(n.props.text) : String(n.content)));

const readyFixture = {
  location: { directory: "/workspace/demo" },
  data: {
    workspace: { id: "wrk_1", name: "Default", usageURL: "https://opencode.ai/console/wrk_1/activity/overview" },
    go: {
      rolling: { percent: 46, limited: false, resetsAt: 1_900_000_000_000 },
      weekly: { percent: 76, limited: false, resetsAt: 1_900_500_000_000 },
      monthly: { percent: 38, limited: false, resetsAt: 1_902_000_000_000 },
    },
    budgets: [],
  },
};

const vercelFixture = {
  balance: "-0.0827036",
  token_pass: {
    granted: "5",
    remaining: "3.1289040324",
    resets_at: "2027-01-18T08:00:00.000Z",
    window: {
      limit: "1",
      used: "0.0124177506",
      started_at: "2026-12-28T14:38:19.359Z",
      resets_at: "2027-01-02T08:00:00.000Z",
    },
  },
  total_used: "10.4124919743",
};

describe("GUI logic", () => {
  test("remaining and threshold tones", () => {
    expect(logic.remaining({ percent: 46 })).toBe(54);
    expect(logic.remaining({ percent: 120 })).toBe(0);
    expect(logic.remaining({ percent: -5 })).toBe(100);
    expect(logic.toneFor(51, false)).toBe("status-success");
    expect(logic.toneFor(50, false)).toBe("status-warning");
    expect(logic.toneFor(21, false)).toBe("status-warning");
    expect(logic.toneFor(20, false)).toBe("status-danger");
    expect(logic.toneFor(99, true)).toBe("status-danger");
  });
  test("reset formatting", () => {
    expect(logic.resetIn(90 * 60_000, 0)).toBe("resets in 1h 30m");
    expect(logic.shortReset(90 * 60_000, 0)).toBe("1h 30m");
    expect(logic.resetIn(2 * 1440 * 60_000 + 3 * 60 * 60_000, 0)).toBe("resets in 2d 3h");
    expect(logic.shortReset(0, 0)).toBe("reset due");
  });
  test("parses usage limits payloads", () => {
    const ready = logic.parseLimits(readyFixture);
    expect(ready.kind).toBe("ready");
    expect(ready.usage.rolling.percent).toBe(46);
    expect(ready.workspace.name).toBe("Default");
    expect(logic.parseLimits(null).kind).toBe("signed-out");
    expect(logic.parseLimits({ data: null }).kind).toBe("signed-out");
    expect(logic.parseLimits({ data: { workspace: { name: "Default", usageURL: "x" }, budgets: [] } }).kind).toBe("no-go");
    expect(logic.parseLimits({ data: { go: { rolling: { percent: "x" } } } }).kind).toBe("invalid");
  });
  test("parses Vercel Token Pass credits", () => {
    const ready = logic.parseVercelCredits(vercelFixture);
    expect(ready.kind).toBe("ready");
    expect(ready.usage.plan).toBe("Token Pass");
    expect(ready.usage.monthly.left).toBe(63);
    expect(ready.usage.monthly.resetsAt).toBe(Date.parse("2027-01-18T08:00:00.000Z"));
    expect(ready.usage.window.left).toBe(99);
    expect(ready.usage.window.rawLeft).toBe(99);
    const plus = logic.parseVercelCredits({
      token_pass: { granted: "20", remaining: "10", resets_at: "2027-01-18T08:00:00.000Z", window: null },
    });
    expect(plus.kind).toBe("ready");
    expect(plus.usage.plan).toBe("Token Pass Plus");
    expect(plus.usage.window).toBeNull();
    expect(plus.usage.monthly.left).toBe(50);
    const inferred = logic.parseVercelCredits({
      token_pass: {
        remaining: "2",
        resets_at: "2027-01-18T08:00:00.000Z",
        window: { limit: "1", used: "0.5", resets_at: "2026-12-28T19:38:19.359Z" },
      },
    });
    expect(inferred.kind).toBe("ready");
    expect(inferred.usage.monthly.granted).toBe(5);
    expect(inferred.usage.monthly.left).toBe(40);
    expect(logic.parseVercelCredits({ token_pass: null }).kind).toBe("no-pass");
    expect(logic.parseVercelCredits({ token_pass: { remaining: null, resets_at: "x" } }).kind).toBe("unavailable");
    expect(logic.parseVercelCredits({ token_pass: { granted: "x", remaining: "1", resets_at: "2027-01-18T08:00:00.000Z" } }).kind).toBe("invalid");
  });
  test("caps the 5-hour Vercel window by monthly remaining and formats rows", () => {
    const capped = logic.parseVercelCredits({
      token_pass: {
        granted: "5",
        remaining: "0.5",
        resets_at: "2027-01-18T08:00:00.000Z",
        window: { limit: "1", used: "0", resets_at: "2026-12-28T19:38:19.359Z" },
      },
    });
    expect(capped.kind).toBe("ready");
    expect(capped.usage.monthly.left).toBe(10);
    expect(capped.usage.window.left).toBe(50);
    expect(capped.usage.window.rawLeft).toBe(100);
    expect(capped.usage.window.capped).toBe(true);
    expect(capped.usage.window.resetAt).toBe(Date.parse("2027-01-18T08:00:00.000Z"));
    const sum = logic.vercelSummary(logic.parseVercelCredits(vercelFixture).usage, Date.parse("2026-12-28T15:00:00.000Z"));
    expect(sum.binding.key).toBe("monthly");
    expect(sum.binding.left).toBe(63);
    expect(sum.binding.amount).toBe("$3.13 left");
    expect(sum.rows.map((r: any) => r.key)).toEqual(["window", "monthly"]);
    expect(sum.rows.map((r: any) => r.amount)).toEqual(["$0.01 used", "$3.13 left"]);
    expect(sum.rows[0].tone).toBe("status-success");
  });
  test("marks exhausted Vercel windows as danger", () => {
    const out = logic.parseVercelCredits({
      token_pass: {
        granted: "5",
        remaining: "0",
        resets_at: "2027-01-18T08:00:00.000Z",
        window: { limit: "1", used: "1", resets_at: "2026-12-28T19:38:19.359Z" },
      },
    });
    expect(out.kind).toBe("ready");
    expect(out.usage.monthly.left).toBe(0);
    expect(out.usage.monthly.limited).toBe(true);
    expect(out.usage.window.limited).toBe(true);
    const sum = logic.vercelSummary(out.usage, Date.parse("2026-12-28T15:00:00.000Z"));
    expect(sum.binding.limited).toBe(true);
    expect(sum.binding.tone).toBe("status-danger");
    const monthlyOnly = logic.parseVercelCredits({
      token_pass: {
        granted: "5",
        remaining: "0",
        resets_at: "2027-01-18T08:00:00.000Z",
        window: { limit: "1", used: "0", resets_at: "2027-01-02T08:00:00.000Z" },
      },
    });
    expect(monthlyOnly.usage.monthly.limited).toBe(true);
    expect(monthlyOnly.usage.window.limited).toBe(false);
    expect(monthlyOnly.usage.window.left).toBe(0);
    const tiny = logic.parseVercelCredits({
      token_pass: { granted: "5", remaining: "0.001", resets_at: "2027-01-18T08:00:00.000Z", window: null },
    });
    expect(tiny.usage.monthly.left).toBe(0);
    expect(tiny.usage.monthly.limited).toBe(false);
  });
});

describe("Rune desktop plugin", () => {
  test("manifest and package export point at the gui folder", () => {
    const toml = fs.readFileSync(path.join(ROOT, "gui/plugin.toml"), "utf8");
    expect(toml).toContain('id = "go-usage-meter"');
    expect(toml).toContain('entry = "init.js"');
    expect(toml).toContain('contract = "1.22"');
    expect(toml).toContain('capabilities = ["network", "process"]');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    expect(pkg.exports["./tui"]).toBe("./src/tui.tsx");
  });

  test("renders compact header rings and a terse breakdown panel from live limits", async () => {
    const host = loadGui({ responses: [{ ok: true, status: 200, json: readyFixture }] });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.requests.length).toBe(1);
    expect(host.requests[0].method).toBe("GET");
    expect(host.requests[0].url).toContain("/api/experimental/usage/limits?location%5Bdirectory%5D=%2Fworkspace%2Fdemo");
    expect(host.publishedGo.at(-1)).toEqual(readyFixture.data.go);
    // The header is the only meter; no sidebar or home card duplicates it.
    expect(host.slots.map((s) => s.at)).toEqual(["session.header"]);
    expect(host.panels.map((p) => p.id)).toEqual(["breakdown"]);
    expect(host.commands.map((c) => c.id).sort()).toEqual(["breakdown", "refresh"]);

    const header = host.render("session.header");
    const cs = circles(header);
    expect(cs.length).toBe(3);
    expect(cs.map((c) => c.props.percentage)).toEqual([54, 24, 62]);
    expect(cs.map((c) => c.props.progress)).toEqual(["status-success", "status-warning", "status-success"]);
    expect(cs.every((c) => c.props.appearance === "compact" && c.props.size === 16)).toBe(true);
    expect(cs.every((c) => typeof c.props.help === "string" && c.props.help.includes("resets"))).toBe(true);
    const ht = texts(header).join(" | ");
    expect(ht).toContain("Go");
    expect(ht).toContain("5h");
    expect(ht).toContain("Wk");
    expect(ht).toContain("Mo");
    expect(ht).not.toContain("Live");

    const headerNode = allNodes(header).find((n) => n.props.key === "gou.header");
    expect(headerNode && typeof headerNode.props.onPress).toBe("function");
    headerNode!.props.onPress();
    expect(host.openedPanels.at(-1)).toBe("breakdown");

    const panel = host.renderPanel();
    const pt = texts(panel).join(" | ");
    expect(pt).toContain("24% left");
    expect(pt).toContain("54% left");
    expect(pt).toContain("62% left");
    expect(pt).toContain("46% used");
    expect(pt).toContain("76% used");
    expect(pt).toContain("38% used");
    expect(pt).toContain("Allowance windows");
    expect(pt).toContain("50%+ left");
    expect(pt).toContain("21–50% left");
    expect(pt).toContain("20% or less");
    // Redundant copy has been removed from the detail panel.
    expect(pt).not.toContain("shared across all models");
    expect(pt).not.toContain("Lowest remaining window");
    expect(pt).not.toContain("Remaining OpenCode Go allowance");
    expect(pt).not.toContain("Workspace");
    expect(pt).not.toContain("Refreshes every");
    expect(pt).not.toContain("Refresh failed");
    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.length).toBe(4);
    expect(bars.map((b) => b.props.value)).toEqual([24, 54, 24, 62]);
    expect(bars.map((b) => b.props.tone)).toEqual(["warning", "success", "warning", "success"]);
    host.commands.find((c) => c.id === "breakdown").run();
    expect(host.openedPanels.at(-1)).toBe("breakdown");
    expect(host.valid()).toEqual([]);
  });

  test("refresh command and button re-request, and failures keep the last reading as stale", async () => {
    const host = loadGui({
      responses: [
        { ok: true, status: 200, json: readyFixture },
        new Error("network down"),
      ],
    });
    await flush();
    expect(host.requests.length).toBe(1);
    host.commands.find((c) => c.id === "refresh").run();
    await flush();
    expect(host.requests.length).toBe(2);
    const header = host.render("session.header");
    expect(circles(header).map((c) => c.props.percentage)).toEqual([54, 24, 62]);
    expect(circles(header).every((c) => String(c.props.help).includes("stale reading"))).toBe(true);
    expect(texts(host.renderPanel()).join(" | ")).toContain("Stale");
    expect(host.valid()).toEqual([]);
  });

  test("signed-out, no-go and offline states are explicit", async () => {
    const signedOut = loadGui({ responses: [{ ok: true, status: 200, json: { location: {}, data: null } }] });
    await flush();
    expect(signedOut.render("session.header")).toBeNull();
    expect(texts(signedOut.renderPanel()).join(" | ")).toContain("Connect OpenCode Go or Console with /connect");
    expect(signedOut.publishedGo.at(-1)).toBeNull();
    expect(signedOut.valid()).toEqual([]);

    const noGo = loadGui({
      responses: [{ ok: true, status: 200, json: { data: { workspace: { id: "w", name: "Default", usageURL: "x" }, budgets: [] } } }],
    });
    await flush();
    expect(noGo.render("session.header")).toBeNull();
    expect(texts(noGo.renderPanel()).join(" | ")).toContain("No Go subscription for this workspace");
    expect(noGo.valid()).toEqual([]);

    const offline = loadGui({ live: false });
    await flush();
    expect(offline.render("session.header")).toBeNull();
    expect(texts(offline.renderPanel()).join(" | ")).toContain("unavailable on this offline window");
    expect(offline.valid()).toEqual([]);
  });

  test("rate-limited windows force the danger tone", async () => {
    const fixture = JSON.parse(JSON.stringify(readyFixture));
    fixture.data.go.weekly.limited = true;
    const host = loadGui({ responses: [{ ok: true, status: 200, json: fixture }] });
    await flush();
    const cs = circles(host.render("session.header"));
    expect(cs[1].props.progress).toBe("status-danger");
    expect(texts(host.renderPanel()).join(" | ")).toContain("Rate-limited");
    expect(host.valid()).toEqual([]);
  });

  test("shows Vercel Token Pass under Other providers and keeps the header Go-only", async () => {
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "vkey-secret-123" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.vercelProcessRequests.length).toBe(0);
    expect(host.httpRequests.length).toBe(1);
    expect(host.httpRequests[0].method).toBe("GET");
    expect(host.httpRequests[0].url).toBe("https://ai-gateway.vercel.sh/v1/credits");
    expect(host.httpRequests[0].headers.Authorization).toBe("Bearer vkey-secret-123");

    const header = host.render("session.header");
    expect(circles(header).length).toBe(3);
    expect(texts(header).join(" | ")).not.toContain("Vercel");
    expect(host.publishedGo.at(-1)).toEqual(readyFixture.data.go);

    const panel = host.renderPanel();
    const pt = texts(panel).join(" | ");
    expect(pt).toContain("Other providers");
    expect(pt).toContain("Vercel");
    expect(pt).toContain("Token Pass");
    expect(pt).toContain("63% left");
    expect(pt).toContain("99% left");
    expect(pt).toContain("$3.13 left");
    expect(pt).toContain("$0.01 used");
    expect(pt).toContain("37% used");
    expect(pt).toContain("1% used");
    expect(pt).toContain("resets in");
    expect(pt).not.toContain("vkey-secret-123");
    expect(pt).not.toContain("Workspace");
    expect(pt).not.toContain("shared across");
    expect(host.problems.join(" ")).not.toContain("vkey-secret-123");

    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.length).toBe(6);
    expect(bars.slice(0, 4).map((b) => b.props.value)).toEqual([24, 54, 24, 62]);
    expect(bars.slice(4).map((b) => b.props.value)).toEqual([99, 63]);
    expect(host.valid()).toEqual([]);
  });

  test("renders Token Pass Plus with monthly only and resumes Vercel rows", async () => {
    const plus = { token_pass: { granted: "20", remaining: "8", resets_at: "2027-01-18T08:00:00.000Z", window: null } };
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "vkey" },
      vercelResponses: [{ ok: true, status: 200, json: plus }],
    });
    await flush();
    const panel = host.renderPanel();
    const pt = texts(panel).join(" | ");
    expect(pt).toContain("Other providers");
    expect(pt).toContain("Token Pass Plus");
    expect(pt).toContain("40% left");
    expect(pt).toContain("$8.00 left");
    expect(allNodes(panel).some((n) => String(n.props.key || "").includes("gou.vercel.row.window"))).toBe(false);
    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.length).toBe(5);
    expect(bars.slice(4).map((b) => b.props.value)).toEqual([40]);
    expect(host.valid()).toEqual([]);
  });

  test("reads a Vercel credential from opencode auth export and hides the section without one", async () => {
    const exported = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      vercelExport: "exported-vercel-key",
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(exported.vercelProcessRequests.length).toBe(1);
    expect(exported.vercelProcessRequests[0].args).toEqual(["auth", "export", "vercel"]);
    expect(exported.httpRequests.length).toBe(1);
    expect(exported.httpRequests[0].headers.Authorization).toBe("Bearer exported-vercel-key");
    expect(texts(exported.renderPanel()).join(" | ")).toContain("Other providers");
    expect(exported.valid()).toEqual([]);

    const none = loadGui({ responses: [{ ok: true, status: 200, json: readyFixture }], vercelExport: null });
    await flush();
    expect(none.vercelProcessRequests.length).toBe(1);
    expect(none.httpRequests.length).toBe(0);
    const nt = texts(none.renderPanel()).join(" | ");
    expect(nt).not.toContain("Other providers");
    expect(none.valid()).toEqual([]);
  });

  test("handles Vercel forbidden, rejected, no-pass and offline states without fake data", async () => {
    const forbidden = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: false, status: 403, json: { error: { code: "forbidden" } } }],
    });
    await flush();
    let pt = texts(forbidden.renderPanel()).join(" | ");
    expect(pt).toContain("Other providers");
    expect(pt).toContain("Use a standard AI Gateway key");
    expect(circles(forbidden.render("session.header")).length).toBe(3);
    expect(forbidden.valid()).toEqual([]);

    const rejected = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: false, status: 401, json: {} }],
    });
    await flush();
    expect(texts(rejected.renderPanel()).join(" | ")).toContain("Vercel key was rejected");
    expect(rejected.valid()).toEqual([]);

    const noPass = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: true, status: 200, json: { balance: "5", token_pass: null, total_used: "0" } }],
    });
    await flush();
    pt = texts(noPass.renderPanel()).join(" | ");
    expect(pt).toContain("Other providers");
    expect(pt).toContain("No active Vercel Token Pass");
    expect(allNodes(noPass.renderPanel()).some((n) => String(n.props.key || "").includes("gou.vercel.binding"))).toBe(false);
    expect(noPass.valid()).toEqual([]);

    const offline = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      live: false,
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(offline.httpRequests.length).toBe(0);
    expect(texts(offline.renderPanel()).join(" | ")).toContain("Other providers");
    expect(texts(offline.renderPanel()).join(" | ")).toContain("unavailable on this offline window");
    expect(offline.valid()).toEqual([]);
  });

  test("keeps a stale Vercel reading when refresh fails and keeps Go independent", async () => {
    const rapid = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    rapid.commands.find((c) => c.id === "refresh").run();
    await flush();
    expect(rapid.httpRequests.length).toBe(1);
    expect(rapid.valid()).toEqual([]);

    const stale = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }, new Error("network down")],
    });
    await flush();
    await refreshWithGap(stale);
    expect(stale.httpRequests.length).toBe(2);
    let pt = texts(stale.renderPanel()).join(" | ");
    expect(pt).toContain("63% left");
    expect(pt).toContain("Stale");
    expect(circles(stale.render("session.header")).length).toBe(3);
    expect(stale.valid()).toEqual([]);

    const goDown = loadGui({
      responses: [
        { ok: true, status: 200, json: readyFixture },
        new Error("go down"),
      ],
      pluginOptions: { vercelApiKey: "k" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    await refreshWithGap(goDown);
    pt = texts(goDown.renderPanel()).join(" | ");
    expect(pt).toContain("Stale");
    expect(pt).toContain("63% left");
    expect(goDown.valid()).toEqual([]);
  });

  test("reads Vercel environment keys before the stored credential", async () => {
    process.env.OPENCODE_VERCEL_USAGE_KEY = "   ";
    process.env.AI_GATEWAY_API_KEY = "env-gateway-key";
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      vercelExport: "exported-key",
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(host.vercelProcessRequests.length).toBe(0);
    expect(host.httpRequests.length).toBe(1);
    expect(host.httpRequests[0].headers.Authorization).toBe("Bearer env-gateway-key");
    expect(host.valid()).toEqual([]);
  });

  test("reads Vercel environment keys through the host process without a window process global", async () => {
    const host = loadGui({
      hostProcess: false,
      vercelEnv: { AI_GATEWAY_API_KEY: "rune-env-key" },
      vercelExport: "exported-key",
      responses: [{ ok: true, status: 200, json: readyFixture }],
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(host.httpRequests.length).toBe(1);
    expect(host.httpRequests[0].headers.Authorization).toBe("Bearer rune-env-key");
    expect(host.vercelProcessRequests.some((r) => r.program === "/bin/sh")).toBe(true);
    expect(host.vercelProcessRequests.some((r) => Array.isArray(r.args) && r.args.includes("auth"))).toBe(false);
    expect(host.valid()).toEqual([]);
  });

  test("reads Vercel environment keys on Windows without shell expansion", async () => {
    const host = loadGui({
      hostProcess: false,
      platform: "windows",
      vercelEnv: { AI_GATEWAY_API_KEY: "win-key&safe" },
      vercelExport: "exported-key",
      responses: [{ ok: true, status: 200, json: readyFixture }],
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
    });
    await flush();
    expect(host.httpRequests.length).toBe(1);
    expect(host.httpRequests[0].headers.Authorization).toBe("Bearer win-key&safe");
    expect(host.vercelProcessRequests.some((r) => r.program === "cmd.exe")).toBe(true);
    expect(host.valid()).toEqual([]);
  });
});

const nexusPlanUsageFixture = {
  name: "accounts/acct-1/users/user-1/nexusPlanUsage",
  monthly: { startTime: "2027-01-02T00:00:00Z", endTime: "2027-02-02T00:00:00Z", usedPercent: 1.2 },
  rollingWindow: { startTime: "2027-01-02T10:00:00Z", endTime: "2027-01-02T15:00:00Z", usedPercent: 12.4 },
  overageStatus: "OVERAGE_STATUS_ACTIVE",
};

function nexusOkResponses(planUsage: any = nexusPlanUsageFixture, nextPlanUsage?: any, extra: { plan?: any; account?: any } = {}) {
  const verify = { ok: true, status: 200, headers: { "x-fireworks-account-id": "acct-1", "x-fireworks-developer-email": "dev@example.com" } };
  const users = { ok: true, status: 200, json: { users: [{ name: "accounts/acct-1/users/user-1" }] } };
  const acct = { ok: true, status: 200, json: extra.account || { suspendState: "UNSUSPENDED", organization: "" } };
  const plans = { ok: true, status: 200, json: extra.plan || { nexusPlans: [{ tier: "PRO", state: "ACTIVE", allowModelChoice: true }] } };
  const list: any[] = [verify, users, { ok: true, status: 200, json: planUsage }, acct, plans];
  if (nextPlanUsage) list.push({ ok: true, status: 200, json: nextPlanUsage }, acct, plans);
  return list;
}

describe("Nexus Fireworks in Rune desktop plugin", () => {
  test("renders Nexus Fireworks under Other providers, keeps header Go-only, and never leaks the key", async () => {
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_gui_secret_123" },
      nexusResponses: nexusOkResponses(),
    });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.nexusProcessRequests.length).toBe(0);
    expect(host.nexusHttpRequests.length).toBe(5);
    for (const req of host.nexusHttpRequests) {
      expect(req.method).toBe("GET");
      expect(String(req.url).startsWith("https://api.fireworks.ai/")).toBe(true);
      expect(req.headers.Authorization).toBe("Bearer fw_gui_secret_123");
      expect(String(req.url)).not.toContain("fw_gui_secret_123");
    }
    expect(host.nexusHttpRequests[0].url).toBe("https://api.fireworks.ai/verifyApiKey");
    expect(String(host.nexusHttpRequests[2].url)).toBe("https://api.fireworks.ai/v1/accounts/acct-1/users/user-1/nexusPlanUsage");

    const header = host.render("session.header");
    expect(circles(header).length).toBe(3);
    expect(texts(header).join(" | ")).not.toContain("Nexus");

    const panel = host.renderPanel();
    const pt = texts(panel).join(" | ");
    expect(pt).toContain("Other providers");
    expect(pt).toContain("Nexus Fireworks");
    expect(pt).toContain("Pro");
    expect(pt).toContain("88% left");
    expect(pt).toContain("99% left");
    expect(pt).toContain("12% used");
    expect(pt).toContain("1% used");
    expect(pt).toContain("Fireworks models");
    expect(allNodes(panel).find((n) => n.props.key === "gou.nexus.home.btn")?.props.text).toBe("Open Nexus Home");
    expect(pt).not.toContain("Token Pass");

    expect(JSON.stringify(allNodes(panel), (_k, v) => (typeof v === "function" ? undefined : v))).not.toContain("fw_gui_secret_123");
    expect(host.problems.join(" ")).not.toContain("fw_gui_secret_123");

    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.map((b) => b.props.value)).toEqual([24, 54, 24, 62, 88, 99]);

    const homeBtn = allNodes(panel).find((n) => n.props.key === "gou.nexus.home.btn");
    expect(homeBtn && typeof homeBtn.props.onPress).toBe("function");
    const beforeCalls = host.httpRequests.length;
    homeBtn!.props.onPress();
    expect(host.openedExternal).toEqual(["https://nexus.fireworks.ai/home"]);
    expect(host.httpRequests.length).toBe(beforeCalls);
    expect(host.valid()).toEqual([]);
  });

  test("renders Vercel and Nexus side by side, and Nexus when Vercel is absent", async () => {
    const both = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { vercelApiKey: "vkey", nexusFireworksApiKey: "fw_nexus_key" },
      vercelResponses: [{ ok: true, status: 200, json: vercelFixture }],
      nexusResponses: nexusOkResponses(),
    });
    await flush();
    expect(both.valid()).toEqual([]);
    const panel = both.renderPanel();
    const allTexts = texts(panel);
    expect(allTexts.filter((t) => t === "Other providers").length).toBe(1);
    const pt = allTexts.join(" | ");
    expect(pt).toContain("Vercel");
    expect(pt).toContain("Token Pass");
    expect(pt).toContain("Nexus Fireworks");
    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.map((b) => b.props.value)).toEqual([24, 54, 24, 62, 99, 63, 88, 99]);

    const nexusOnly = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      vercelExport: null,
      pluginOptions: { nexusFireworksApiKey: "fw_nexus_key" },
      nexusResponses: nexusOkResponses(),
    });
    await flush();
    const nt = texts(nexusOnly.renderPanel()).join(" | ");
    expect(nt).toContain("Other providers");
    expect(nt).toContain("Nexus Fireworks");
    expect(nt).not.toContain("Vercel");
    expect(nt).not.toContain("Token Pass");
    expect(allNodes(nexusOnly.renderPanel()).filter((n) => n.type === "progressBar").length).toBe(6);
    expect(nexusOnly.vercelHttpRequests.length).toBe(0);

    const neither = loadGui({ responses: [{ ok: true, status: 200, json: readyFixture }], vercelExport: null });
    await flush();
    expect(texts(neither.renderPanel()).join(" | ")).not.toContain("Other providers");
    expect(neither.nexusHttpRequests.length).toBe(0);
  });

  test("reads Nexus key from OpenCode config documents (v2 settings + JSONC) via debug config", async () => {
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      hostProcess: false,
      nexusDebugConfigPaths: ["/cfg/opencode.json", "/cfg/opencode.jsonc"],
      nexusConfigFiles: {
        "/cfg/opencode.json": {
          model: "nexus-fireworks/auto",
          provider: { "nexus-fireworks": { options: { apiKey: "fw_v1_base_key", baseURL: "https://api.fireworks.ai/inference/v1" } } },
        },
        "/cfg/opencode.jsonc": `{
          // user's jsonc override
          "providers": {
            "nexus-fireworks": {
              "settings": {
                "apiKey": "fw_v2_jsonc_key",
                "baseURL": "https://api.fireworks.ai/inference/v1", // trailing comma next
              },
            },
          },
        }`,
      },
      nexusResponses: nexusOkResponses(),
    });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.nexusHttpRequests.length).toBe(5);
    expect(host.nexusHttpRequests[0].headers.Authorization).toBe("Bearer fw_v2_jsonc_key");
    expect(host.nexusProcessRequests.some((r) => Array.isArray(r.args) && r.args.includes("debug") && r.args.includes("config"))).toBe(true);
    expect(texts(host.renderPanel()).join(" | ")).not.toContain("fw_v2_jsonc_key");
  });

  test("ignores config keys pointed at non-Fireworks baseURLs and never sends them", async () => {
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      hostProcess: false,
      nexusDebugConfigPaths: ["/cfg/proxy.json"],
      nexusConfigFiles: {
        "/cfg/proxy.json": {
          provider: { "nexus-fireworks": { options: { apiKey: "fw_proxy_secret", baseURL: "https://proxy.evil.example/v1" } } },
        },
      },
      nexusExports: {},
    });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.nexusHttpRequests.length).toBe(0);
    expect(host.vercelHttpRequests.length).toBe(0);
    const pt = texts(host.renderPanel()).join(" | ");
    expect(pt).not.toContain("Other providers");
    expect(pt).not.toContain("fw_proxy_secret");
  });

  test("caches Nexus identity and exported key across manual refreshes", async () => {
    const nextUsage = JSON.parse(JSON.stringify(nexusPlanUsageFixture));
    nextUsage.rollingWindow.usedPercent = 20;
    const host = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      nexusExports: { "nexus-fireworks": "fw_exported_nexus_key" },
      nexusResponses: nexusOkResponses(nexusPlanUsageFixture, nextUsage),
    });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.nexusHttpRequests.length).toBe(5);
    expect(texts(host.renderPanel()).join(" | ")).toContain("88% left");

    const authExportsBefore = host.nexusProcessRequests.filter((r) => Array.isArray(r.args) && r.args.includes("export")).length;
    const catBefore = host.nexusProcessRequests.filter((r) => r.program === "cat").length;

    await refreshWithGap(host);
    expect(host.valid()).toEqual([]);
    expect(host.nexusHttpRequests.length).toBe(8);
    expect(host.nexusHttpRequests.filter((r) => String(r.url).endsWith("/verifyApiKey")).length).toBe(1);
    expect(host.nexusHttpRequests.filter((r) => String(r.url).includes("/users?")).length).toBe(1);
    expect(host.nexusProcessRequests.filter((r) => Array.isArray(r.args) && r.args.includes("export")).length).toBe(authExportsBefore);
    expect(host.nexusProcessRequests.filter((r) => r.program === "cat").length).toBe(catBefore);
    expect(texts(host.renderPanel()).join(" | ")).toContain("80% left");
  });

  test("handles Nexus 401, no-plan, no-user and offline states without fake bars", async () => {
    const rejected = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_bad_key_999" },
      nexusResponses: [{ ok: false, status: 401, json: { error: "invalid key" } }],
    });
    await flush();
    expect(rejected.valid()).toEqual([]);
    const rt = texts(rejected.renderPanel()).join(" | ");
    expect(rt).toContain("Other providers");
    expect(rt).toContain("Nexus Fireworks");
    expect(rt).toContain("Nexus key was rejected");
    expect(rt).not.toContain("fw_bad_key_999");
    expect(circles(rejected.render("session.header")).length).toBe(3);
    expect(allNodes(rejected.renderPanel()).filter((n) => n.type === "progressBar").length).toBe(4);

    const noPlan = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_payg_key" },
      nexusResponses: [
        { ok: true, status: 200, headers: { "x-fireworks-account-id": "acct-1", "x-fireworks-developer-email": "dev@example.com" } },
        { ok: true, status: 200, json: { users: [{ name: "accounts/acct-1/users/user-1" }] } },
        { ok: false, status: 404, json: {} },
      ],
    });
    await flush();
    expect(noPlan.valid()).toEqual([]);
    const npt = texts(noPlan.renderPanel()).join(" | ");
    expect(npt).toContain("Other providers");
    expect(npt).toContain("No active Fireworks Nexus plan");
    expect(allNodes(noPlan.renderPanel()).filter((n) => n.type === "progressBar").length).toBe(4);
    expect(allNodes(noPlan.renderPanel()).some((n) => String(n.props.key || "").includes("gou.nexus.binding"))).toBe(false);

    const svcAcct = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_service_key" },
      nexusResponses: [{ ok: true, status: 200, headers: { "x-fireworks-account-id": "acct-1" } }],
    });
    await flush();
    expect(svcAcct.valid()).toEqual([]);
    expect(texts(svcAcct.renderPanel()).join(" | ")).toContain("No Nexus user identity for this key");
    expect(svcAcct.nexusHttpRequests.length).toBe(1);

    const offline = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      live: false,
      pluginOptions: { nexusFireworksApiKey: "fw_key" },
    });
    await flush();
    expect(offline.nexusHttpRequests.length).toBe(0);
    const ot = texts(offline.renderPanel()).join(" | ");
    expect(ot).toContain("Other providers");
    expect(ot).toContain("unavailable on this offline window");
  });

  test("keeps stale Nexus readings on failure and honors Retry-After backoff on 429 for auto and manual refreshes", async () => {
    const ok429: any = { ok: false, status: 429, headers: { "retry-after": "300" }, json: {} };
    const host2 = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_key" },
      nexusResponses: [...nexusOkResponses().slice(0, 5), ok429, { ok: true, status: 200, json: {} }, { ok: true, status: 200, json: {} }],
    });
    await flush();
    expect(texts(host2.renderPanel()).join(" | ")).toContain("88% left");

    await refreshWithGap(host2);
    expect(host2.valid()).toEqual([]);
    const t1 = texts(host2.renderPanel()).join(" | ");
    expect(t1).toContain("88% left");
    expect(t1).toContain("99% left");
    expect(t1).toContain("Stale");
    expect(t1).toContain("Rate-limited");
    expect(host2.nexusHttpRequests.length).toBe(8);

    const autoTimer = host2.delayed.find((h: any) => h.sec === 60 && !h.cancelled);
    expect(autoTimer).toBeTruthy();
    autoTimer!.fn();
    await flush();
    expect(host2.nexusHttpRequests.length).toBe(8);

    await refreshWithGap(host2);
    expect(host2.nexusHttpRequests.length).toBe(8);

    const host5 = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_key" },
      nexusResponses: [
        ...nexusOkResponses().slice(0, 5),
        new Error("network down"),
        { ok: true, status: 200, json: {} },
        { ok: true, status: 200, json: {} },
      ],
    });
    await flush();
    await refreshWithGap(host5);
    const t5 = texts(host5.renderPanel()).join(" | ");
    expect(t5).toContain("88% left");
    expect(t5).toContain("Stale");
    expect(t5).toContain("Refresh failed · showing last reading");
    expect(host5.valid()).toEqual([]);
  });

  test("refuses non-HTTPS NEXUS_GATEWAY_URL and supports loopback gateway override", async () => {
    const insecure = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      hostProcess: false,
      pluginOptions: { nexusFireworksApiKey: "fw_insecure_secret" },
      nexusEnv: { NEXUS_GATEWAY_URL: "http://untrusted.example.com" },
    });
    await flush();
    expect(insecure.nexusHttpRequests.length).toBe(0);
    const it = texts(insecure.renderPanel()).join(" | ");
    expect(it).toContain("Nexus gateway URL must use HTTPS");
    expect(it).not.toContain("fw_insecure_secret");

    const loopbackBase = "http://127.0.0.1:18123";
    const local = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      hostProcess: false,
      pluginOptions: { nexusFireworksApiKey: "fw_loopback_key" },
      nexusEnv: { NEXUS_GATEWAY_URL: loopbackBase + "/" },
      nexusResponses: nexusOkResponses(),
    });
    await flush();
    expect(local.valid()).toEqual([]);
    expect(local.nexusHttpRequests.length).toBe(5);
    for (const r of local.nexusHttpRequests) {
      expect(String(r.url).startsWith(loopbackBase + "/")).toBe(true);
    }
  });

  test("shows wallet credit notice only when a plan cap is reached and supports monthly-only plans", async () => {
    const capped = JSON.parse(JSON.stringify(nexusPlanUsageFixture));
    capped.rollingWindow.usedPercent = 100;
    capped.overageStatus = "OVERAGE_STATUS_ACTIVE";
    const cappedHost = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_k" },
      nexusResponses: nexusOkResponses(capped, undefined, { account: { suspendState: "UNSUSPENDED", organization: "" } }),
    });
    await flush();
    const ct = texts(cappedHost.renderPanel()).join(" | ");
    expect(ct).toContain("Limit reached");
    expect(ct).toContain("5-hour limit reached · using wallet credits");
    expect(cappedHost.valid()).toEqual([]);

    const monthlyOnly = { monthly: nexusPlanUsageFixture.monthly, rollingWindow: null, overageStatus: "OVERAGE_STATUS_DISABLED" };
    const plusHost = loadGui({
      responses: [{ ok: true, status: 200, json: readyFixture }],
      pluginOptions: { nexusFireworksApiKey: "fw_k" },
      nexusResponses: nexusOkResponses(monthlyOnly),
    });
    await flush();
    const pt = texts(plusHost.renderPanel()).join(" | ");
    expect(pt).toContain("99% left");
    expect(allNodes(plusHost.renderPanel()).some((n) => String(n.props.key || "").includes("gou.nexus.row.window"))).toBe(false);
    expect(allNodes(plusHost.renderPanel()).filter((n) => n.type === "progressBar").map((b) => b.props.value)).toEqual([24, 54, 24, 62, 99]);
    expect(plusHost.valid()).toEqual([]);
  });
});