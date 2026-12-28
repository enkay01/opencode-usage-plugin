"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const L = require("./logic");

const REFRESH_MS = 30_000;
const EVENT_DELAY_MS = 2_000;
const MIN_REQUEST_GAP_MS = 10_000;
const REQUEST_TIMEOUT_S = 15;

module.exports = plugin.defineWindow((ctx) => {
  const svc = (name) => {
    try {
      return ctx.GetService(name);
    } catch (e) {
      return null;
    }
  };
  const Server = svc("Server");
  const Models = svc("Models");
  const Composer = svc("Composer");
  const Sessions = svc("Sessions");
  const Console = svc("Console");
  const Layout = svc("Layout");
  const Http = svc("Http");
  const Process = svc("Process");
  const App = svc("App");

  const changed = ctx.CreateSignal();
  let usage = null;
  let workspace = null;
  let phase = "loading"; // loading | ready | signed-out | no-go | offline | error
  let stale = false;
  let statusText = "Loading Go usage…";
  let lastUpdated = 0;
  let lastRequest = 0;
  let inFlight = false;
  let pending = false;
  let disposed = false;
  let scheduled = null;
  let pollTimer = null;

  // Vercel Token Pass uses its own API, credential, polling and failure state.
  let vercelUsage = null;
  let vercelPhase = "loading"; // loading | ready | no-credential | no-pass | offline | error
  let vercelStale = false;
  let vercelStatusText = "";
  let vercelLastUpdated = 0;
  let vercelLastRequest = 0;
  let vercelKeyCache = "";
  let vercelInFlight = false;
  let vercelPending = false;
  let vercelScheduled = null;
  let vercelPollTimer = null;

  function warn(where, err) {
    try {
      if (Console && typeof Console.Warn === "function") {
        Console.Warn("go-usage " + where + ": " + (err && err.message ? err.message : String(err)));
      }
    } catch (e) {
      // Logging must never break a refresh.
    }
  }

  function spawn(fn) {
    try {
      if (typeof task !== "undefined" && task && typeof task.spawn === "function") return task.spawn(fn);
    } catch (e) {
      warn("spawn", e);
    }
    try {
      void fn();
    } catch (e) {
      warn("spawn", e);
    }
  }

  function later(seconds, fn) {
    try {
      if (typeof task !== "undefined" && task && typeof task.delay === "function") return task.delay(seconds, fn);
    } catch (e) {
      warn("delay", e);
    }
    return setTimeout(fn, seconds * 1000);
  }

  function cancelLater(handle) {
    if (handle == null) return;
    try {
      if (typeof task !== "undefined" && task && typeof task.cancel === "function" && handle && typeof handle.cancel === "function") {
        task.cancel(handle);
        return;
      }
    } catch (e) {}
    try {
      clearTimeout(handle);
    } catch (e) {}
  }

  function publish(go) {
    try {
      if (Models && typeof Models.SetGoUsage === "function") Models.SetGoUsage(go);
    } catch (e) {
      warn("publish", e);
    }
  }

  function currentDirectory() {
    try {
      const dir = Composer && typeof Composer.Directory === "function" ? Composer.Directory() : "";
      if (dir) return String(dir);
    } catch (e) {}
    try {
      const session = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
      const dir = session && session.directory ? session.directory : "";
      if (dir) return String(dir);
    } catch (e) {}
    return "";
  }

  function commit(next) {
    if (disposed) return;
    usage = next.usage;
    workspace = next.workspace !== undefined ? next.workspace : workspace;
    phase = next.phase;
    stale = !!next.stale;
    statusText = next.statusText;
    if (next.lastUpdated !== undefined) lastUpdated = next.lastUpdated;
    publish(usage && phase === "ready" ? usage : null);
    try {
      changed.Fire();
    } catch (e) {}
  }

  async function refresh(force) {
    if (disposed) return;
    if (inFlight) {
      pending = true;
      return;
    }
    const now = Date.now();
    if (!force && now - lastRequest < MIN_REQUEST_GAP_MS) return;
    if (!Server || typeof Server.RequestAsync !== "function") {
      commit({ usage: null, workspace: null, phase: "offline", stale: false, statusText: "Usage needs an OpenCode server" });
      return;
    }
    if (typeof Server.IsLive === "function" && !Server.IsLive()) {
      commit({ usage: null, workspace: null, phase: "offline", stale: false, statusText: "Usage is unavailable on this offline window" });
      return;
    }
    inFlight = true;
    lastRequest = now;
    try {
      const directory = currentDirectory();
      const encoded = Server && typeof Server.EncodeUri === "function" ? Server.EncodeUri(directory) : encodeURIComponent(directory);
      const path = "/api/experimental/usage/limits?location%5Bdirectory%5D=" + encoded;
      const res = await Server.RequestAsync("GET", path, null, { timeout: REQUEST_TIMEOUT_S });
      if (disposed) return;
      if (!res || !res.ok) {
        throw new Error(res && res.error ? res.error : "Usage request failed (HTTP " + (res ? res.status : 0) + ")");
      }
      const raw = res.json;
      // A 2xx with an explicit null data field means signed out.
      if (raw == null || (typeof raw === "object" && raw.workspace == null && raw.data === null)) {
        commit({
          usage: null,
          workspace: null,
          phase: "signed-out",
          stale: false,
          statusText: "Connect OpenCode Go or Console with /connect",
          lastUpdated: 0,
        });
        return;
      }
      const parsed = L.parseLimits(raw);
      if (parsed.kind === "signed-out") {
        commit({
          usage: null,
          workspace: null,
          phase: "signed-out",
          stale: false,
          statusText: "Connect OpenCode Go or Console with /connect",
          lastUpdated: 0,
        });
      } else if (parsed.kind === "no-go") {
        commit({
          usage: null,
          workspace: parsed.workspace,
          phase: "no-go",
          stale: false,
          statusText: "No Go subscription for this workspace",
          lastUpdated: 0,
        });
      } else if (parsed.kind === "invalid") {
        throw new Error("Invalid Go usage response");
      } else {
        commit({
          usage: parsed.usage,
          workspace: parsed.workspace,
          phase: "ready",
          stale: false,
          statusText: "",
          lastUpdated: Date.now(),
        });
      }
    } catch (e) {
      if (disposed) return;
      if (usage) {
        // Keep the last reading and mark it stale, as the TUI plugin does.
        commit({ usage, phase: "ready", stale: true, statusText: "Refresh failed · showing last reading" });
      } else {
        commit({ usage: null, phase: "error", stale: false, statusText: "Usage unavailable · retrying" });
      }
    } finally {
      inFlight = false;
      if (pending && !disposed) {
        pending = false;
        schedule();
      }
    }
  }

  function commitVercel(next) {
    if (disposed) return;
    if (next.usage !== undefined) vercelUsage = next.usage;
    vercelPhase = next.phase;
    vercelStale = !!next.stale;
    vercelStatusText = next.statusText || "";
    if (next.lastUpdated !== undefined) vercelLastUpdated = next.lastUpdated;
    try {
      changed.Fire();
    } catch (e) {}
  }

  function optionVercelKey() {
    try {
      if (ctx && ctx.options && typeof ctx.options.vercelApiKey === "string") {
        const value = ctx.options.vercelApiKey.trim();
        if (value) return value;
      }
    } catch (e) {}
    try {
      if (App && typeof App.PluginOptions === "function") {
        const options = App.PluginOptions();
        if (options && typeof options.vercelApiKey === "string") {
          const value = options.vercelApiKey.trim();
          if (value) return value;
        }
      }
    } catch (e) {}
    return "";
  }

  function hasDirectEnv() {
    try {
      return typeof process !== "undefined" && !!(process && process.env);
    } catch (e) {
      return false;
    }
  }

  function directEnvKey() {
    try {
      const env = process.env;
      for (const name of ["OPENCODE_VERCEL_USAGE_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"]) {
        const value = env[name];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    } catch (e) {}
    return "";
  }

  function hostPlatform() {
    try {
      if (App && typeof App.Platform === "string" && App.Platform) return App.Platform;
    } catch (e) {}
    try {
      if (typeof process !== "undefined" && process && typeof process.platform === "string") {
        if (process.platform === "win32") return "windows";
        if (process.platform === "darwin") return "macos";
        if (process.platform === "linux") return "linux";
      }
    } catch (e) {}
    return "";
  }

  async function processEnvKey() {
    if (!Process || typeof Process.RunAsync !== "function") return "";
    const names = ["OPENCODE_VERCEL_USAGE_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"];
    const platform = hostPlatform();
    try {
      if (platform === "windows") {
        const script = names.map((name) => "set " + name).join(" & ") + " & exit /b 0";
        const output = await Process.RunAsync({ program: "cmd.exe", args: ["/d", "/s", "/c", script], timeout: REQUEST_TIMEOUT_S });
        if (!output || output.ok !== true || typeof output.stdout !== "string") return "";
        const values = {};
        for (const line of output.stdout.replace(/\r/g, "").split("\n")) {
          const split = line.indexOf("=");
          if (split <= 0) continue;
          const name = line.slice(0, split).trim();
          if (names.includes(name)) values[name] = line.slice(split + 1).trim();
        }
        for (const name of names) {
          if (values[name]) return values[name];
        }
        return "";
      }
      if (platform !== "macos" && platform !== "linux") return "";
      const script = 'printf "%s\\n%s\\n%s\\n" "${OPENCODE_VERCEL_USAGE_KEY:-}" "${AI_GATEWAY_API_KEY:-}" "${VERCEL_OIDC_TOKEN:-}"';
      const output = await Process.RunAsync({ program: "/bin/sh", args: ["-c", script], timeout: REQUEST_TIMEOUT_S });
      if (!output || output.ok !== true || typeof output.stdout !== "string") return "";
      const lines = output.stdout.replace(/\r/g, "").split("\n");
      for (let i = 0; i < names.length; i++) {
        const value = (lines[i] || "").trim();
        if (value && value !== "%" + names[i] + "%") return value;
      }
    } catch (e) {}
    return "";
  }

  function parseExportedCredential(output) {
    if (!output || output.ok !== true || typeof output.stdout !== "string") return "";
    try {
      const list = JSON.parse(output.stdout);
      if (!Array.isArray(list)) return "";
      const active = list.find((entry) => entry && entry.active && entry.value && entry.value.type === "key" && typeof entry.value.key === "string");
      return active && active.value.key.trim() ? active.value.key.trim() : "";
    } catch (e) {
      return "";
    }
  }

  async function readVercelKey() {
    const configured = optionVercelKey();
    if (configured) return configured;
    if (hasDirectEnv()) {
      const envKey = directEnvKey();
      if (envKey) return envKey;
    } else {
      const envKey = await processEnvKey();
      if (envKey) return envKey;
    }
    if (vercelKeyCache) return vercelKeyCache;
    if (!Process || typeof Process.RunAsync !== "function") return "";
    try {
      let cli = null;
      if (App && typeof App.CliCommand === "function") cli = App.CliCommand();
      const fallback = hostPlatform() === "windows" ? "opencode.cmd" : "opencode";
      const program = cli && cli.program ? cli.program : fallback;
      const args = (cli && Array.isArray(cli.args) ? cli.args : []).concat(["auth", "export", "vercel"]);
      const output = await Process.RunAsync({ program, args, timeout: REQUEST_TIMEOUT_S });
      const key = parseExportedCredential(output);
      if (key) vercelKeyCache = key;
      return key;
    } catch (e) {
      warn("vercel credential", e);
      return "";
    }
  }

  async function refreshVercel() {
    if (disposed) return;
    if (vercelInFlight) {
      vercelPending = true;
      return;
    }
    const now = Date.now();
    if (now - vercelLastRequest < MIN_REQUEST_GAP_MS) return;
    vercelInFlight = true;
    vercelLastRequest = now;
    try {
      const key = await readVercelKey();
      if (disposed) return;
      if (!key) {
        commitVercel({ usage: null, phase: "no-credential", stale: false, statusText: "", lastUpdated: 0 });
        return;
      }
      if (Server && typeof Server.IsLive === "function" && !Server.IsLive()) {
        commitVercel({ usage: null, phase: "offline", stale: false, statusText: "Usage is unavailable on this offline window" });
        return;
      }
      if (!Http || typeof Http.FetchAsync !== "function") throw new Error("HTTP service unavailable");
      const res = await Http.FetchAsync({
        url: "https://ai-gateway.vercel.sh/v1/credits",
        method: "GET",
        headers: { Authorization: "Bearer " + key, Accept: "application/json" },
        timeout: REQUEST_TIMEOUT_S,
      });
      if (disposed) return;
      if (!res || !res.ok) {
        const status = res && typeof res.status === "number" ? res.status : 0;
        if (status === 401) {
          vercelKeyCache = "";
          commitVercel({ usage: null, phase: "error", stale: false, statusText: "Vercel key was rejected" });
          return;
        }
        if (status === 403) {
          vercelKeyCache = "";
          commitVercel({ usage: null, phase: "error", stale: false, statusText: "Vercel key cannot read usage. Use a standard AI Gateway key." });
          return;
        }
        throw new Error("Vercel credits request failed (HTTP " + status + ")");
      }
      let raw = res.json;
      if (raw === undefined && typeof res.text === "string" && res.text) {
        try { raw = JSON.parse(res.text); } catch (e) { raw = null; }
      }
      const parsed = L.parseVercelCredits(raw);
      if (parsed.kind === "no-pass") {
        commitVercel({ usage: null, phase: "no-pass", stale: false, statusText: "No active Vercel Token Pass", lastUpdated: 0 });
      } else if (parsed.kind === "unavailable") {
        if (vercelUsage) commitVercel({ usage: vercelUsage, phase: "ready", stale: true, statusText: "Refresh failed · showing last reading" });
        else commitVercel({ usage: null, phase: "error", stale: false, statusText: "Vercel Token Pass balance is unavailable" });
      } else if (parsed.kind === "invalid") {
        throw new Error("Invalid Vercel usage response");
      } else {
        commitVercel({ usage: parsed.usage, phase: "ready", stale: false, statusText: "", lastUpdated: Date.now() });
      }
    } catch (e) {
      if (disposed) return;
      if (vercelUsage) commitVercel({ usage: vercelUsage, phase: "ready", stale: true, statusText: "Refresh failed · showing last reading" });
      else commitVercel({ usage: null, phase: "error", stale: false, statusText: "Vercel usage unavailable" });
    } finally {
      vercelInFlight = false;
      if (vercelPending && !disposed) {
        vercelPending = false;
        scheduleVercel();
      }
    }
  }

  function scheduleVercel() {
    if (disposed || vercelScheduled != null) return;
    const delay = Math.max(EVENT_DELAY_MS, vercelLastRequest + MIN_REQUEST_GAP_MS - Date.now());
    vercelScheduled = later(delay / 1000, () => {
      vercelScheduled = null;
      if (!disposed) spawn(() => refreshVercel());
    });
  }

  function pollVercel() {
    if (disposed) return;
    vercelPollTimer = later(REFRESH_MS / 1000, () => {
      vercelPollTimer = null;
      if (disposed) return;
      try {
        changed.Fire();
      } catch (e) {}
      spawn(() => refreshVercel());
      pollVercel();
    });
  }

  function schedule() {
    if (disposed || scheduled != null) return;
    const delay = Math.max(EVENT_DELAY_MS, lastRequest + MIN_REQUEST_GAP_MS - Date.now());
    scheduled = later(delay / 1000, () => {
      scheduled = null;
      if (!disposed) spawn(() => refresh(true));
    });
  }

  function poll() {
    if (disposed) return;
    pollTimer = later(REFRESH_MS / 1000, () => {
      pollTimer = null;
      if (disposed) return;
      try {
        changed.Fire();
      } catch (e) {}
      spawn(() => refresh(true));
      poll();
    });
  }

  // Session executions and returning online refresh shortly after they settle.
  try {
    if (Server && typeof Server.OnEvent === "function") {
      for (const prefix of ["session.execution.", "session.idle"]) {
        const signal = Server.OnEvent(prefix, { allServers: true });
        if (signal && typeof signal.Connect === "function") signal.Connect(() => { schedule(); scheduleVercel(); });
      }
    }
    if (Server && Server.Connected && typeof Server.Connected.Connect === "function") {
      Server.Connected.Connect((connected) => {
        if (connected) { schedule(); scheduleVercel(); }
      });
    }
  } catch (e) {
    warn("events", e);
  }

  try {
    if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
      ctx.Disposing.Connect(() => {
        disposed = true;
        cancelLater(scheduled);
        scheduled = null;
        cancelLater(pollTimer);
        pollTimer = null;
        cancelLater(vercelScheduled);
        vercelScheduled = null;
        cancelLater(vercelPollTimer);
        vercelPollTimer = null;
        vercelKeyCache = "";
        publish(null);
      });
    }
  } catch (e) {
    warn("dispose", e);
  }

  function openBreakdown() {
    try {
      if (Layout && typeof Layout.OpenPanel === "function") Layout.OpenPanel("breakdown");
    } catch (e) {
      warn("panel", e);
    }
  }

  function triggerRefresh() {
    if (disposed) return;
    try {
      changed.Fire();
    } catch (e) {}
    spawn(() => refresh(true));
    spawn(() => refreshVercel());
  }

  const summary = () => {
    if (!usage) return [];
    const now = Date.now();
    return L.WINDOWS.map((item) => L.windowSummary(item, usage[item.key], now));
  };

  function toneName(tone) {
    if (tone === "status-success") return "success";
    if (tone === "status-warning") return "warning";
    return "danger";
  }

  // Badges only mark exceptions. The normal reading has no pill.
  function statusBadge() {
    if (phase === "offline") return { text: "Offline", variant: "neutral" };
    if (phase === "signed-out") return { text: "Not connected", variant: "neutral" };
    if (phase === "no-go") return { text: "No Go plan", variant: "neutral" };
    if (phase === "error") return { text: "Unavailable", variant: "danger" };
    if (phase === "ready" && stale) return { text: "Stale", variant: "warning" };
    return null;
  }

  function ringBox(item, size, strokeWidth) {
    const fontSize = size >= 52 ? 13 : size >= 40 ? 11.5 : 10;
    const lineHeight = size >= 52 ? 16 : size >= 40 ? 14 : 12;
    return ui.box({ key: "gou." + item.key + ".ringbox", w: size, h: size, label: item.help }, [
      ui.progressCircle({
        key: "gou." + item.key + ".ring",
        pin: { left: 0, top: 0 },
        percentage: item.left,
        appearance: "indicator",
        size,
        strokeWidth,
        track: "surface-3",
        progress: item.tone,
        label: item.help,
        help: item.help,
      }),
      ui.text(item.left + "%", {
        key: "gou." + item.key + ".pct",
        w: size,
        pin: { left: 0, top: Math.round((size - lineHeight) / 2) },
        size: fontSize,
        lineHeight,
        textAlign: "center",
        weight: "semibold",
        color: item.tone,
        tabular: true,
        noWrap: true,
      }),
    ]);
  }

  function statusIconColor() {
    if (phase === "error" || phase === "signed-out") return "status-warning";
    return "text-weaker";
  }

  function statusLine(key) {
    const icon = phase === "signed-out" ? "keyboard" : phase === "offline" ? "server" : phase === "error" ? "warning" : "info";
    return ui.row({ key, gap: 8, align: "center", w: "full" }, [
      phase === "loading"
        ? ui.loader({ key: "gou.loader", size: 14 })
        : ui.icon(icon, { key: "gou.status.icon", size: 14, color: statusIconColor() }),
      ui.text(statusText, { key: "gou.status.text", size: 11.5, color: "text-weak", wrap: true, grow: 1, lineHeight: 16 }),
    ]);
  }

  function refreshButton(key) {
    return ui.iconButton({
      key,
      icon: "refresh",
      label: "Refresh Go usage",
      size: "small",
      variant: "ghost",
      color: "icon-weak",
      help: "Refresh Go usage",
      onPress: triggerRefresh,
    });
  }

  function badgeNode(key, badge) {
    return badge ? ui.badge({ key, text: badge.text, variant: badge.variant }) : null;
  }
  function thresholdLegend() {
    return ui.row({ key: "gou.panel.legend", gap: 12, align: "center", w: "full", wrap: true }, [
      ui.row({ key: "gou.panel.legend.ok", gap: 5, align: "center" }, [
        ui.box({ key: "gou.panel.legend.dot.ok", w: 7, h: 7, radius: 4, fill: "status-success" }),
        ui.text("50%+ left", { key: "gou.panel.legend.t.ok", size: 10.5, color: "text-weaker", noWrap: true }),
      ]),
      ui.row({ key: "gou.panel.legend.warn", gap: 5, align: "center" }, [
        ui.box({ key: "gou.panel.legend.dot.warn", w: 7, h: 7, radius: 4, fill: "status-warning" }),
        ui.text("21–50% left", { key: "gou.panel.legend.t.warn", size: 10.5, color: "text-weaker", noWrap: true }),
      ]),
      ui.row({ key: "gou.panel.legend.danger", gap: 5, align: "center" }, [
        ui.box({ key: "gou.panel.legend.dot.danger", w: 7, h: 7, radius: 4, fill: "status-danger" }),
        ui.text("20% or less", { key: "gou.panel.legend.t.danger", size: 10.5, color: "text-weaker", noWrap: true }),
      ]),
    ]);
  }

  function vercelBadge() {
    if (vercelPhase === "ready" && vercelStale) return { text: "Stale", variant: "warning" };
    return null;
  }

  function renderVercelSection() {
    if (vercelPhase === "no-credential" || vercelPhase === "loading") return null;
    const summary = vercelUsage ? L.vercelSummary(vercelUsage, Date.now()) : null;
    if (!summary) {
      if (!vercelStatusText) return null;
      const icon = vercelPhase === "offline" ? "server" : vercelPhase === "no-pass" ? "info" : "warning";
      const iconColor = vercelPhase === "offline" || vercelPhase === "no-pass" ? "text-weaker" : "status-warning";
      return ui.col({ key: "gou.other", w: "full", gap: 8 }, [
        ui.text("Other providers", { key: "gou.other.title", size: 12, color: "text-weak", weight: "medium" }),
        ui.frame(
          { key: "gou.other.state", direction: "col", w: "full", pad: 12, gap: 8, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1 },
          [
            ui.row({ key: "gou.other.state.row", gap: 8, align: "center", w: "full" }, [
              ui.icon(icon, { key: "gou.other.state.icon", size: 14, color: iconColor }),
              ui.text(vercelStatusText, { key: "gou.other.state.text", size: 11.5, color: "text-weak", wrap: true, grow: 1, lineHeight: 16 }),
            ]),
          ],
        ),
      ]);
    }

    const badge = vercelBadge();
    const binding = summary.binding;
    const headerBlock = ui.col({ key: "gou.vercel.head", w: "full", pad: 12, gap: 8 }, [
      ui.row({ key: "gou.vercel.head.row", gap: 8, align: "center", w: "full" }, [
        ui.text("Vercel", { key: "gou.vercel.name", size: 13, weight: "semibold", color: "text-strong", grow: 1, noWrap: true }),
        ui.badge({ key: "gou.vercel.plan", text: summary.plan, variant: "neutral" }),
        badgeNode("gou.vercel.badge", badge),
        ui.text(binding.left != null ? binding.left + "% left" : binding.amount, {
          key: "gou.vercel.binding",
          size: 12.5,
          weight: "semibold",
          color: binding.tone,
          tabular: true,
          mono: true,
          noWrap: true,
        }),
      ].filter(Boolean)),
      binding.left != null
        ? ui.progressBar({ key: "gou.vercel.bar", value: binding.left, max: 100, tone: toneName(binding.tone), height: 4, label: binding.help })
        : null,
    ].filter(Boolean));

    const rowChildren = [headerBlock, ui.divider({ key: "gou.vercel.div", color: "border-weak" })];
    summary.rows.forEach((item, index) => {
      if (index > 0) rowChildren.push(ui.divider({ key: "gou.vercel.row.div." + item.key, color: "border-weak" }));
      rowChildren.push(
        ui.col({ key: "gou.vercel.row." + item.key, w: "full", pad: 12, gap: 8 }, [
          ui.row({ key: "gou.vercel.row." + item.key + ".top", gap: 8, align: "center", w: "full" }, [
            ui.box({ key: "gou.vercel.row." + item.key + ".dot", w: 8, h: 8, radius: 4, fill: item.tone }),
            ui.text(item.label, { key: "gou.vercel.row." + item.key + ".label", size: 13, weight: "medium", color: "text-base", grow: 1, noWrap: true }),
            item.limited ? ui.badge({ key: "gou.vercel.row." + item.key + ".limited", text: "Exhausted", variant: "danger" }) : null,
            item.left != null ? ui.text(item.left + "% left", { key: "gou.vercel.row." + item.key + ".left", size: 12.5, weight: "semibold", color: item.tone, tabular: true, mono: true, noWrap: true }) : null,
          ].filter(Boolean)),
          item.left != null
            ? ui.progressBar({ key: "gou.vercel.row." + item.key + ".bar", value: item.left, max: 100, tone: toneName(item.tone), height: 4, label: item.help })
            : null,
          ui.row({ key: "gou.vercel.row." + item.key + ".bottom", gap: 8, align: "center", w: "full" }, [
            ui.text(item.reset, { key: "gou.vercel.row." + item.key + ".reset", size: 11, color: "text-weaker", grow: 1, noWrap: true }),
            item.usedPct != null ? ui.text(item.usedPct + "% used", { key: "gou.vercel.row." + item.key + ".used", size: 11, color: "text-weaker", tabular: true, noWrap: true }) : null,
            ui.text(item.amount, { key: "gou.vercel.row." + item.key + ".amount", size: 11, color: "text-weaker", tabular: true, mono: true, noWrap: true }),
          ].filter(Boolean)),
        ].filter(Boolean)),
      );
    });

    return ui.col({ key: "gou.other", w: "full", gap: 8 }, [
      ui.text("Other providers", { key: "gou.other.title", size: 12, color: "text-weak", weight: "medium" }),
      ui.frame(
        { key: "gou.vercel.card", direction: "col", w: "full", gap: 0, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true },
        rowChildren,
      ),
    ]);
  }

  // Session header: compact rings that open the breakdown panel.
  function renderHeader() {
    const items = summary();
    if (!items.length) return null;
    const staleNote = stale ? " · stale reading" : "";
    return ui.row({
      key: "gou.header",
      gap: 9,
      align: "center",
      mr: 4,
      role: "button",
      focusable: true,
      cursor: "pointer",
      label: "Open Go usage breakdown",
      help: "Open Go usage breakdown",
      onPress: openBreakdown,
    }, [
      ui.text("Go", { key: "gou.header.label", size: 10.5, weight: "semibold", color: "text-weaker", tracking: 0.4, noWrap: true }),
      ...items.map((item) =>
        ui.row({ key: "gou.header." + item.key, gap: 4, align: "center" }, [
          ui.progressCircle({
            key: "gou.header." + item.key + ".ring",
            percentage: item.left,
            appearance: "compact",
            size: 16,
            strokeWidth: 2,
            track: "surface-3",
            progress: item.tone,
            label: item.help + staleNote,
            help: item.help + staleNote,
          }),
          ui.text(item.short, { key: "gou.header." + item.key + ".short", size: 10.5, color: "text-weak", noWrap: true }),
        ])
      ),
    ]);
  }

  // Breakdown panel: the same breakdown layout as the app's Context panel, using the
  // three allowance windows the server reports. No per-model split is invented.
  function renderBreakdown() {
    const badge = statusBadge();
    const items = summary();
    const other = renderVercelSection();

    if (!items.length) {
      const children = [
        ui.row({ key: "gou.panel.statehead", gap: 8, align: "center", justify: "end", w: "full" }, [
          badgeNode("gou.panel.badge", badge),
          refreshButton("gou.panel.refresh"),
        ].filter(Boolean)),
        ui.frame({ key: "gou.panel.state", direction: "col", w: "full", pad: 14, gap: 10, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
          statusLine("gou.panel.status"),
        ]),
      ];
      if (other) {
        children.push(ui.divider({ key: "gou.other.divider", color: "border-weak" }));
        children.push(other);
      }
      return ui.col({ key: "gou.panel", w: "full", h: "full", pad: 16, gap: 14, fill: "bg-base", scrollY: true }, children);
    }

    const constrained = items.reduce((best, item) => {
      if (item.limited && !best.limited) return item;
      if (best.limited && !item.limited) return best;
      return item.left < best.left ? item : best;
    }, items[0]);

    const summaryBlock = ui.col({ key: "gou.panel.summary", w: "full", gap: 10 }, [
      ui.row({ key: "gou.panel.hero", gap: 12, align: "center", w: "full" }, [
        ringBox(constrained, 44, 3.5),
        ui.col({ key: "gou.panel.hero.text", gap: 2, grow: 1, shrink: true }, [
          ui.text(constrained.left + "% left", { key: "gou.panel.hero.pct", size: 20, weight: "semibold", color: "text-strong", tabular: true, noWrap: true }),
          ui.text(constrained.label + " window · " + constrained.reset, { key: "gou.panel.hero.sub", size: 11.5, color: "text-weak", truncate: true }),
        ]),
        badgeNode("gou.panel.badge", badge),
        refreshButton("gou.panel.refresh"),
      ].filter(Boolean)),
      ui.progressBar({ key: "gou.panel.bar", value: constrained.left, max: 100, tone: toneName(constrained.tone), height: 6, label: constrained.help }),
    ]);

    const listRows = [];
    items.forEach((item, index) => {
      if (index > 0) listRows.push(ui.divider({ key: "gou.panel.div." + item.key, color: "border-weak" }));
      listRows.push(
        ui.col({ key: "gou.panel.row." + item.key, w: "full", pad: 12, gap: 8 }, [
          ui.row({ key: "gou.panel.row." + item.key + ".top", gap: 8, align: "center", w: "full" }, [
            ui.box({ key: "gou.panel.row." + item.key + ".dot", w: 8, h: 8, radius: 4, fill: item.tone }),
            ui.text(item.label, { key: "gou.panel.row." + item.key + ".label", size: 13, weight: "medium", color: "text-base", grow: 1, noWrap: true }),
            item.limited ? ui.badge({ key: "gou.panel.row." + item.key + ".limited", text: "Rate-limited", variant: "danger" }) : null,
            ui.text(item.left + "% left", { key: "gou.panel.row." + item.key + ".left", size: 12.5, weight: "semibold", color: item.tone, tabular: true, mono: true, noWrap: true }),
          ].filter(Boolean)),
          ui.progressBar({ key: "gou.panel.row." + item.key + ".bar", value: item.left, max: 100, tone: toneName(item.tone), height: 4, label: item.help }),
          ui.row({ key: "gou.panel.row." + item.key + ".bottom", gap: 8, align: "center", w: "full" }, [
            ui.text(item.reset, { key: "gou.panel.row." + item.key + ".reset", size: 11, color: "text-weaker", grow: 1, noWrap: true }),
            ui.text((100 - item.left) + "% used", { key: "gou.panel.row." + item.key + ".used", size: 11, color: "text-weaker", tabular: true, noWrap: true }),
          ]),
        ]),
      );
    });

    const legend = thresholdLegend();

    const children = [
      summaryBlock,
      ui.col({ key: "gou.panel.windows", w: "full", gap: 8 }, [
        ui.text("Allowance windows", { key: "gou.panel.windows.title", size: 12, color: "text-weak", weight: "medium" }),
        ui.frame(
          {
            key: "gou.panel.list",
            direction: "col",
            w: "full",
            gap: 0,
            radius: 12,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            clip: true,
          },
          listRows,
        ),
      ]),
    ];
    if (other) {
      children.push(ui.divider({ key: "gou.other.divider", color: "border-weak" }));
      children.push(other);
    }
    children.push(legend);
    return ui.col({ key: "gou.panel", w: "full", h: "full", pad: 16, gap: 14, fill: "bg-base", scrollY: true }, children);
  }

  function memo(view, key, version, build) {
    try {
      if (view && typeof view.Memo === "function") return view.Memo(key, version, build);
    } catch (e) {
      warn("memo", e);
    }
    try {
      return build();
    } catch (e) {
      warn("render", e);
      return null;
    }
  }

  function versionOf(props) {
    let fire = 0;
    try {
      fire = changed.Version();
    } catch (e) {}
    const dir = props && props.directory ? String(props.directory) : "";
    return fire + ":" + dir + ":" + Math.floor(Date.now() / 30000);
  }

  try {
    if (typeof ctx.AddSlot === "function") {
      ctx.AddSlot({
        id: "go-usage-header",
        at: "session.header",
        order: 20,
        render: (view, props) =>
          memo(view, "go-usage-header", versionOf(props), () => {
            try {
              return renderHeader();
            } catch (e) {
              warn("header", e);
              return null;
            }
          }),
      });
    }
    if (typeof ctx.AddPanel === "function") {
      ctx.AddPanel({
        id: "breakdown",
        title: "Go usage",
        description: "Remaining 5-hour, weekly and monthly Go allowance",
        icon: "window-analytics",
        order: 60,
        width: 420,
        mobile: { title: "Go usage", order: 60, kind: "drawer", icon: "window-analytics" },
        render: (view, props) =>
          memo(view, "go-usage-panel", versionOf(props), () => {
            try {
              return renderBreakdown();
            } catch (e) {
              warn("breakdown", e);
              return null;
            }
          }),
      });
    }
    if (typeof ctx.AddCommand === "function") {
      ctx.AddCommand({
        id: "refresh",
        title: "Go usage: Refresh",
        description: "Refresh the OpenCode Go allowance meters",
        keywords: "go usage refresh allowance limits",
        section: "general",
        run: triggerRefresh,
      });
      ctx.AddCommand({
        id: "breakdown",
        title: "Go usage: Open breakdown",
        description: "Show the remaining Go allowance windows and reset times",
        keywords: "go usage breakdown allowance limits",
        section: "general",
        run: openBreakdown,
      });
    }
  } catch (e) {
    warn("contributions", e);
  }

  poll();
  spawn(() => refresh(true));
  pollVercel();
  spawn(() => refreshVercel());
});
