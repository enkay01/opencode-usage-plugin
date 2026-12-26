import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
const logic = require(path.join(ROOT, "gui/logic.js"));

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

function loadGui(options: {
  responses?: Array<{ ok?: boolean; status?: number; json?: any; error?: string } | Error>;
  live?: boolean;
  directory?: string;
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
  };
  const ctx = {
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
  const factory = new Function("require", "module", "exports", "task", source);
  factory(customRequire, module, module.exports, task);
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
    slots, panels, commands, requests, publishedGo, openedPanels, problems, pressables, delayed,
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
});

describe("Rune desktop plugin", () => {
  test("manifest and package export point at the gui folder", () => {
    const toml = fs.readFileSync(path.join(ROOT, "gui/plugin.toml"), "utf8");
    expect(toml).toContain('id = "go-usage-meter"');
    expect(toml).toContain('entry = "init.js"');
    expect(toml).toContain('contract = "1.22"');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    expect(pkg.exports["./tui"]).toBe("./src/tui.tsx");
  });

  test("renders one themed sidebar meter and a breakdown panel from live limits", async () => {
    const host = loadGui({ responses: [{ ok: true, status: 200, json: readyFixture }] });
    await flush();
    expect(host.valid()).toEqual([]);
    expect(host.requests.length).toBe(1);
    expect(host.requests[0].method).toBe("GET");
    expect(host.requests[0].url).toContain("/api/experimental/usage/limits?location%5Bdirectory%5D=%2Fworkspace%2Fdemo");
    expect(host.publishedGo.at(-1)).toEqual(readyFixture.data.go);
    // One persistent meter in the sidebar (shown on Home and in sessions); no duplicate slots.
    expect(host.slots.map((s) => s.at).sort()).toEqual(["sidebar.footer"]);
    expect(host.panels.map((p) => p.id)).toEqual(["breakdown"]);
    expect(host.commands.map((c) => c.id).sort()).toEqual(["breakdown", "refresh"]);

    for (const slot of ["sidebar.footer"]) {
      const root = host.render(slot);
      const cs = circles(root);
      expect(cs.length).toBe(3);
      expect(cs.map((c) => c.props.percentage)).toEqual([54, 24, 62]);
      expect(cs.map((c) => c.props.progress)).toEqual(["status-success", "status-warning", "status-success"]);
      expect(cs.every((c) => c.props.appearance === "indicator")).toBe(true);
      expect(cs.every((c) => typeof c.props.help === "string" && c.props.help.length > 0)).toBe(true);
      const tx = texts(root).join(" | ");
      expect(tx).toContain("54%");
      expect(tx).toContain("24%");
      expect(tx).toContain("62%");
      expect(tx).toContain("5-hour");
      expect(tx).toContain("Weekly");
      expect(tx).toContain("Monthly");
      // Normal state has no Live badge; badges only mark exceptions.
      expect(tx).not.toContain("Live");
    }
    const home = host.render("sidebar.footer");
    expect(texts(home).join(" | ")).toContain("Go usage");
    const pctNode = allNodes(home).find((n) => n.type === "text" && n.content === "54%");
    expect(pctNode && pctNode.props.textAlign).toBe("center");
    expect(pctNode && pctNode.props.pin).toBeTruthy();

    const panel = host.renderPanel();
    const pt = texts(panel).join(" | ");
    expect(pt).toContain("Go usage");
    expect(pt).toContain("Allowance windows");
    expect(pt).toContain("24% left");
    expect(pt).toContain("54% left");
    expect(pt).toContain("62% left");
    expect(pt).toContain("46% used");
    expect(pt).toContain("76% used");
    expect(pt).toContain("38% used");
    const bars = allNodes(panel).filter((n) => n.type === "progressBar");
    expect(bars.length).toBe(4);
    expect(bars.map((b) => b.props.value)).toEqual([24, 54, 24, 62]);
    expect(bars.map((b) => b.props.tone)).toEqual(["warning", "success", "warning", "success"]);
    host.commands.find((c) => c.id === "breakdown").run();
    expect(host.openedPanels.at(-1)).toBe("breakdown");
    const card = allNodes(home).find((n) => n.props.key === "gou.sb.card");
    expect(card && typeof card.props.onPress).toBe("function");
    card!.props.onPress();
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
    expect(texts(host.render("sidebar.footer")).join(" | ")).toContain("Stale");
    expect(texts(host.render("sidebar.footer")).join(" | ")).toContain("Refresh failed · showing last reading");
    expect(circles(host.render("sidebar.footer")).map((c) => c.props.percentage)).toEqual([54, 24, 62]);
    expect(host.renderPanel()).toBeTruthy();
    expect(host.valid()).toEqual([]);
  });

  test("signed-out, no-go and offline states are explicit", async () => {
    const signedOut = loadGui({ responses: [{ ok: true, status: 200, json: { location: {}, data: null } }] });
    await flush();
    expect(texts(signedOut.render("sidebar.footer")).join(" | ")).toContain("Connect OpenCode Go or Console with /connect");
    expect(signedOut.publishedGo.at(-1)).toBeNull();
    expect(texts(signedOut.renderPanel()).join(" | ")).toContain("Connect OpenCode Go or Console with /connect");
    expect(signedOut.valid()).toEqual([]);

    const noGo = loadGui({
      responses: [{ ok: true, status: 200, json: { data: { workspace: { id: "w", name: "Default", usageURL: "x" }, budgets: [] } } }],
    });
    await flush();
    expect(texts(noGo.render("sidebar.footer")).join(" | ")).toContain("No Go subscription for this workspace");
    expect(noGo.valid()).toEqual([]);

    const offline = loadGui({ live: false });
    await flush();
    expect(texts(offline.render("sidebar.footer")).join(" | ")).toContain("unavailable on this offline window");
    expect(offline.valid()).toEqual([]);
  });

  test("rate-limited windows force the danger tone", async () => {
    const fixture = JSON.parse(JSON.stringify(readyFixture));
    fixture.data.go.weekly.limited = true;
    const host = loadGui({ responses: [{ ok: true, status: 200, json: fixture }] });
    await flush();
    const cs = circles(host.render("sidebar.footer"));
    expect(cs[1].props.progress).toBe("status-danger");
    expect(texts(host.render("sidebar.footer")).join(" | ")).toContain("Rate-limited");
    expect(texts(host.renderPanel()).join(" | ")).toContain("Rate-limited");
    expect(host.valid()).toEqual([]);
  });
});
