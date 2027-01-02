"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const L = require("./logic");

const REFRESH_MS = 30_000;
const EVENT_DELAY_MS = 2_000;
const MIN_REQUEST_GAP_MS = 10_000;
const REQUEST_TIMEOUT_S = 15;
const NEXUS_POLL_MS = 60_000; // Matches Nexus CLI's 60s CREDIT_STANDING_TTL_MS.
const NEXUS_NO_PLAN_POLL_MS = 5 * 60_000; // Matches Nexus CLI's 5-minute no-plan TTL.
const NEXUS_MANUAL_GAP_MS = 10_000; // Floor between explicit manual refreshes.
const NEXUS_TIMEOUT_S = 5; // Matches Nexus CLI's background fetch timeout.
const NEXUS_MAX_BODY_CHARS = 256 * 1024;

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
  const System = svc("System");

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

  // Nexus Fireworks (Fireworks Nexus plan) has its own polling, identity and failure state.
  let nexusUsage = null;
  let nexusPhase = "loading"; // loading | ready | no-credential | no-plan | no-user | offline | error
  let nexusStale = false;
  let nexusStatusText = "";
  let nexusLastUpdated = 0;
  let nexusLastRequest = 0;
  let nexusKeyCache = "";
  let nexusBaseUrlCache = "";
  let nexusIdentityCache = null;
  let nexusIdentityKey = "";
  let nexusCooldownUntil = 0;
  let nexusCooldownKind = ""; // rate | auth | transient
  let nexusNoPlan = false;
  let nexusInFlight = false;
  let nexusPending = false;
  let nexusScheduled = null;
  let nexusPollTimer = null;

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

  function commitNexus(next) {
    if (disposed) return;
    if (next.usage !== undefined) nexusUsage = next.usage;
    nexusPhase = next.phase;
    nexusStale = !!next.stale;
    nexusStatusText = next.statusText || "";
    if (next.lastUpdated !== undefined) nexusLastUpdated = next.lastUpdated;
    if (next.noPlan !== undefined) nexusNoPlan = !!next.noPlan;
    try {
      changed.Fire();
    } catch (e) {}
  }

  function optionNexusKey() {
    try {
      if (ctx && ctx.options && typeof ctx.options.nexusFireworksApiKey === "string") {
        const value = ctx.options.nexusFireworksApiKey.trim();
        if (value) return value;
      }
    } catch (e) {}
    try {
      if (App && typeof App.PluginOptions === "function") {
        const options = App.PluginOptions();
        if (options && typeof options.nexusFireworksApiKey === "string") {
          const value = options.nexusFireworksApiKey.trim();
          if (value) return value;
        }
      }
    } catch (e) {}
    return "";
  }

  async function processNexusEnvValues() {
    const names = ["OPENCODE_NEXUS_FIREWORKS_USAGE_KEY", "FIREWORKS_API_KEY", "NEXUS_GATEWAY_URL"];
    const values = {};
    if (hasDirectEnv()) {
      try {
        for (const name of names) {
          const v = process.env[name];
          if (typeof v === "string" && v.trim()) values[name] = v.trim();
        }
        if (typeof process.env.HOME === "string" && process.env.HOME.trim()) values.HOME = process.env.HOME.trim();
      } catch (e) {}
      return values;
    }
    if (!Process || typeof Process.RunAsync !== "function") return values;
    const platform = hostPlatform();
    try {
      if (platform === "windows") {
        const allNames = names.concat(["USERPROFILE"]);
        const script = allNames.map((name) => "set " + name).join(" & ") + " & exit /b 0";
        const output = await Process.RunAsync({ program: "cmd.exe", args: ["/d", "/s", "/c", script], timeout: REQUEST_TIMEOUT_S });
        if (!output || output.ok !== true || typeof output.stdout !== "string") return values;
        for (const line of output.stdout.replace(/\r/g, "").split("\n")) {
          const split = line.indexOf("=");
          if (split <= 0) continue;
          const name = line.slice(0, split).trim();
          const value = line.slice(split + 1).trim();
          if (allNames.includes(name) && value && value !== "%" + name + "%") values[name] = value;
        }
        return values;
      }
      if (platform !== "macos" && platform !== "linux") return values;
      const script = 'printf "%s\\n%s\\n%s\\n%s\\n" "${OPENCODE_NEXUS_FIREWORKS_USAGE_KEY:-}" "${FIREWORKS_API_KEY:-}" "${NEXUS_GATEWAY_URL:-}" "${HOME:-}"';
      const output = await Process.RunAsync({ program: "/bin/sh", args: ["-c", script], timeout: REQUEST_TIMEOUT_S });
      if (!output || output.ok !== true || typeof output.stdout !== "string") return values;
      const lines = output.stdout.replace(/\r/g, "").split("\n");
      const keys = names.concat(["HOME"]);
      for (let i = 0; i < keys.length; i++) {
        const value = (lines[i] || "").trim();
        if (value) values[keys[i]] = value;
      }
    } catch (e) {}
    return values;
  }

  async function runCliWithArgs(extraArgs, timeout) {
    if (!Process || typeof Process.RunAsync !== "function") return null;
    try {
      let cli = null;
      if (App && typeof App.CliCommand === "function") cli = App.CliCommand();
      const fallback = hostPlatform() === "windows" ? "opencode.cmd" : "opencode";
      const program = cli && cli.program ? cli.program : fallback;
      const args = (cli && Array.isArray(cli.args) ? cli.args : []).concat(extraArgs);
      return await Process.RunAsync({ program, args, timeout });
    } catch (e) {
      return null;
    }
  }

  async function readConfigNexusKeySpec(homeDir) {
    const paths = [];
    const debugOut = await runCliWithArgs(["debug", "config"], 10);
    if (debugOut && debugOut.ok === true && typeof debugOut.stdout === "string") {
      try {
        const list = JSON.parse(debugOut.stdout);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && item.type === "document" && typeof item.path === "string" && item.path.trim()) {
              paths.push(item.path.trim());
            }
          }
        }
      } catch (e) {}
    }
    const cleanHome = String(homeDir || "").replace(/[\\/]+$/, "");
    if (!paths.length && cleanHome) {
      paths.push(cleanHome + "/.config/opencode/opencode.json", cleanHome + "/.config/opencode/opencode.jsonc");
    }
    const unique = Array.from(new Set(paths)).slice(0, 8);
    const platform = hostPlatform();
    const texts = await Promise.all(unique.map(async (p) => {
      try {
        let res = null;
        if (platform === "windows") {
          res = await Process.RunAsync({
            program: "powershell.exe",
            args: ["-NoProfile", "-Command", "Get-Content -Raw -LiteralPath $args[0]", p],
            timeout: REQUEST_TIMEOUT_S,
          });
        } else {
          res = await Process.RunAsync({ program: "cat", args: [p], timeout: REQUEST_TIMEOUT_S });
        }
        if (res && res.ok === true && typeof res.stdout === "string") return res.stdout;
      } catch (e) {}
      return null;
    }));
    const docs = [];
    for (const text of texts) {
      if (!text || text.length > 16 * 1024 * 1024) continue;
      try {
        docs.push(JSON.parse(L.nexus.stripJsonComments(text)));
      } catch (e) {}
    }
    if (!docs.length) return null;
    return L.nexus.findNexusKeySpec(L.nexus.mergeOpencodeConfigs(docs));
  }

  async function readNexusAuthExportKey() {
    const targets = ["nexus-fireworks", "fireworks-ai", "fireworks"];
    for (const target of targets) {
      if (disposed) return "";
      const output = await runCliWithArgs(["auth", "export", target], REQUEST_TIMEOUT_S);
      const key = parseExportedCredential(output);
      if (key) return key;
    }
    return "";
  }

  async function readNexusKey() {
    const envValues = await processNexusEnvValues();
    const envForGateway = hasDirectEnv()
      ? process.env
      : { NEXUS_GATEWAY_URL: envValues.NEXUS_GATEWAY_URL || "" };
    const baseUrl = L.nexus.nexusGatewayBase(envForGateway);
    if (!baseUrl) return { key: "", baseUrl: "", insecureGateway: true };

    if (nexusKeyCache && nexusBaseUrlCache) return { key: nexusKeyCache, baseUrl: nexusBaseUrlCache };

    let key = optionNexusKey();
    if (!key) key = envValues.OPENCODE_NEXUS_FIREWORKS_USAGE_KEY || "";
    if (!key) {
      const spec = await readConfigNexusKeySpec(envValues.HOME || envValues.USERPROFILE || "");
      if (spec) {
        if (spec.kind === "literal") key = spec.key;
        else if (spec.kind === "env") {
          const fromEnv = hasDirectEnv() ? process.env[spec.envName] : envValues[spec.envName];
          if (typeof fromEnv === "string" && fromEnv.trim()) key = fromEnv.trim();
        }
      }
    }
    if (!key) key = envValues.FIREWORKS_API_KEY || "";
    if (!key) key = await readNexusAuthExportKey();

    const trimmed = typeof key === "string" ? key.trim() : "";
    if (trimmed) {
      nexusKeyCache = trimmed;
      nexusBaseUrlCache = baseUrl;
    }
    return { key: trimmed, baseUrl };
  }

  async function nexusGetJson(url, key) {
    const res = await Http.FetchAsync({
      url,
      method: "GET",
      headers: { Authorization: "Bearer " + key, Accept: "application/json" },
      timeout: NEXUS_TIMEOUT_S,
    });
    if (!res || !res.ok) {
      const status = res && typeof res.status === "number" ? res.status : 0;
      const err = new Error("Nexus HTTP " + status);
      err.status = status;
      const retryHeader = L.nexus.headerValue(res && res.headers, "retry-after");
      err.retryAfterMs = L.nexus.parseRetryAfterMs(retryHeader);
      throw err;
    }
    let raw = res.json;
    if (raw === undefined) {
      const text = typeof res.text === "string" ? res.text : "";
      if (text.length > NEXUS_MAX_BODY_CHARS) throw new Error("Nexus response body too large");
      if (text.trim()) {
        try { raw = JSON.parse(text); } catch (e) { throw new Error("Invalid Nexus JSON response"); }
      }
    }
    return { headers: res.headers || {}, body: raw === undefined ? {} : raw };
  }

  async function resolveNexusIdentityGui(key, baseUrl) {
    const verify = await nexusGetJson(baseUrl + "/verifyApiKey", key);
    const accountHeader = L.nexus.headerValue(verify.headers, "x-fireworks-account-id").replace(/^accounts\//, "").trim();
    const email = L.nexus.headerValue(verify.headers, "x-fireworks-developer-email");
    if (!L.nexus.isValidIdSegment(accountHeader) || !email) return null;

    const query = "filter=" + encodeURIComponent('email="' + email + '"') + "&pageSize=2";
    const usersRes = await nexusGetJson(
      baseUrl + "/v1/accounts/" + encodeURIComponent(accountHeader) + "/users?" + query,
      key,
    );
    const users = usersRes.body && typeof usersRes.body === "object" && Array.isArray(usersRes.body.users)
      ? usersRes.body.users
      : [];
    const names = [];
    for (const u of users) {
      const parsed = L.nexus.parseUserResourceName(u && u.name);
      if (parsed && !names.includes(parsed.userName)) names.push(parsed.userName);
    }
    if (names.length !== 1) return null;
    const identity = L.nexus.parseUserResourceName(names[0]);
    if (!identity || !L.nexus.isValidIdSegment(identity.accountId) || !L.nexus.isValidIdSegment(identity.userId)) return null;
    return identity;
  }

  async function refreshNexus(force) {
    if (disposed) return;
    if (nexusInFlight) {
      nexusPending = true;
      return;
    }
    const now = Date.now();
    if (now < nexusCooldownUntil && !(force && nexusCooldownKind !== "rate")) return;
    const minGap = force ? NEXUS_MANUAL_GAP_MS : (nexusNoPlan ? NEXUS_NO_PLAN_POLL_MS : NEXUS_POLL_MS);
    if (now - nexusLastRequest < minGap) return;
    if (!Http || typeof Http.FetchAsync !== "function") {
      commitNexus({ usage: nexusUsage, phase: nexusUsage ? "ready" : "error", stale: !!nexusUsage, statusText: nexusUsage ? "Refresh failed · showing last reading" : "HTTP service unavailable", noPlan: false });
      return;
    }
    if (Server && typeof Server.IsLive === "function" && !Server.IsLive()) {
      commitNexus({ usage: nexusUsage, phase: "offline", stale: false, statusText: "Usage is unavailable on this offline window", noPlan: false });
      return;
    }

    nexusInFlight = true;
    nexusLastRequest = now;
    try {
      const cred = await readNexusKey();
      if (disposed) return;
      if (cred.insecureGateway) {
        commitNexus({ usage: null, phase: "error", stale: false, statusText: "Nexus gateway URL must use HTTPS", noPlan: false });
        return;
      }
      const key = cred.key;
      const baseUrl = cred.baseUrl || L.nexus.NEXUS_DEFAULT_BASE_URL;
      if (!key) {
        nexusIdentityCache = null;
        nexusIdentityKey = "";
        commitNexus({ usage: null, phase: "no-credential", stale: false, statusText: "", lastUpdated: 0, noPlan: false });
        return;
      }

      let identity = nexusIdentityCache && nexusIdentityKey === key ? nexusIdentityCache : null;
      if (!identity) {
        identity = await resolveNexusIdentityGui(key, baseUrl);
        if (disposed) return;
        if (!identity) {
          commitNexus({ usage: null, phase: "no-user", stale: false, statusText: "No Nexus user identity for this key", lastUpdated: 0, noPlan: true });
          return;
        }
        nexusIdentityCache = identity;
        nexusIdentityKey = key;
      }

      const acct = encodeURIComponent(identity.accountId);
      const user = encodeURIComponent(identity.userId);
      const wrap = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
      const results = await Promise.all([
        wrap(nexusGetJson(baseUrl + "/v1/accounts/" + acct + "/users/" + user + "/nexusPlanUsage", key)),
        wrap(nexusGetJson(baseUrl + "/v1/accounts/" + acct, key)),
        wrap(nexusGetJson(baseUrl + "/v1/accounts/" + acct + "/nexusPlans", key)),
      ]);
      if (disposed) return;

      const usageR = results[0];
      const accountR = results[1];
      const plansR = results[2];
      if (!usageR.ok) {
        const err = usageR.e;
        const status = err && typeof err.status === "number" ? err.status : 0;
        if (status === 401) {
          nexusKeyCache = "";
          nexusBaseUrlCache = "";
          nexusIdentityCache = null;
          nexusIdentityKey = "";
          nexusCooldownUntil = Date.now() + NEXUS_NO_PLAN_POLL_MS;
          nexusCooldownKind = "auth";
          commitNexus({ usage: null, phase: "error", stale: false, statusText: "Nexus key was rejected", noPlan: true });
          return;
        }
        if (L.nexus.isNexusDefiniteRefusal(status)) {
          nexusIdentityCache = null;
          commitNexus({ usage: null, phase: "no-plan", stale: false, statusText: "No active Fireworks Nexus plan", lastUpdated: 0, noPlan: true });
          return;
        }
        throw err;
      }

      const interpreted = L.nexus.interpretNexusBodies(
        usageR.v.body,
        accountR.ok ? accountR.v.body : null,
        plansR.ok ? plansR.v.body : null,
      );
      if (interpreted.kind === "invalid") throw new Error("Invalid Nexus usage response");
      if (interpreted.kind === "unavailable") {
        if (nexusUsage) commitNexus({ usage: nexusUsage, phase: "ready", stale: true, statusText: "Refresh failed · showing last reading", noPlan: false });
        else commitNexus({ usage: null, phase: "error", stale: false, statusText: "Nexus plan usage unavailable", noPlan: false });
        return;
      }

      nexusCooldownUntil = 0;
      nexusCooldownKind = "";
      commitNexus({
        usage: interpreted.usage,
        phase: "ready",
        stale: false,
        statusText: "",
        lastUpdated: Date.now(),
        noPlan: false,
      });
    } catch (e) {
      if (disposed) return;
      const status = e && typeof e.status === "number" ? e.status : 0;
      if (status === 401) {
        nexusKeyCache = "";
        nexusBaseUrlCache = "";
        nexusIdentityCache = null;
        nexusIdentityKey = "";
        nexusCooldownUntil = Date.now() + NEXUS_NO_PLAN_POLL_MS;
        nexusCooldownKind = "auth";
        commitNexus({ usage: null, phase: "error", stale: false, statusText: "Nexus key was rejected", noPlan: true });
        return;
      }
      if (status === 429) {
        const retryMs = e && typeof e.retryAfterMs === "number" ? e.retryAfterMs : 60_000;
        nexusCooldownUntil = Date.now() + Math.max(60_000, retryMs) + Math.floor(Math.random() * 10_000);
        nexusCooldownKind = "rate";
      } else if (status === 408 || status >= 500 || status === 0) {
        nexusCooldownUntil = Date.now() + 60_000 + Math.floor(Math.random() * 10_000);
        nexusCooldownKind = "transient";
      }
      if (nexusUsage) {
        commitNexus({
          usage: nexusUsage,
          phase: "ready",
          stale: true,
          statusText: status === 429 ? "Rate-limited · showing last reading" : "Refresh failed · showing last reading",
          noPlan: false,
        });
      } else {
        commitNexus({
          usage: null,
          phase: "error",
          stale: false,
          statusText: status === 429 ? "Nexus usage rate-limited" : "Nexus usage unavailable",
          noPlan: false,
        });
      }
    } finally {
      nexusInFlight = false;
      if (nexusPending && !disposed) {
        nexusPending = false;
        scheduleNexus();
      }
    }
  }

  function scheduleNexus() {
    if (disposed || nexusScheduled != null) return;
    const minGap = nexusNoPlan ? NEXUS_NO_PLAN_POLL_MS : NEXUS_POLL_MS;
    const delay = Math.max(EVENT_DELAY_MS, nexusLastRequest + minGap - Date.now());
    nexusScheduled = later(delay / 1000, () => {
      nexusScheduled = null;
      if (!disposed) spawn(() => refreshNexus(false));
    });
  }

  function pollNexus() {
    if (disposed) return;
    nexusPollTimer = later(NEXUS_POLL_MS / 1000, () => {
      nexusPollTimer = null;
      if (disposed) return;
      try {
        changed.Fire();
      } catch (e) {}
      spawn(() => refreshNexus(false));
      pollNexus();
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
        if (signal && typeof signal.Connect === "function") signal.Connect(() => { schedule(); scheduleVercel(); scheduleNexus(); });
      }
    }
    if (Server && Server.Connected && typeof Server.Connected.Connect === "function") {
      Server.Connected.Connect((connected) => {
        if (connected) { schedule(); scheduleVercel(); scheduleNexus(); }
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
        cancelLater(nexusScheduled);
        nexusScheduled = null;
        cancelLater(nexusPollTimer);
        nexusPollTimer = null;
        vercelKeyCache = "";
        nexusKeyCache = "";
        nexusBaseUrlCache = "";
        nexusIdentityCache = null;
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
    spawn(() => refreshNexus(true));
  }

  function openExternalUrl(url) {
    try {
      if (System && typeof System.OpenExternal === "function") { System.OpenExternal(url); return; }
    } catch (e) {}
    try {
      if (App && typeof App.OpenExternal === "function") App.OpenExternal(url);
    } catch (e) {}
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

  function providerStateCard(keyPrefix, title, phase, statusText) {
    const icon = phase === "offline" ? "server" : phase === "no-plan" || phase === "no-pass" ? "info" : "warning";
    const iconProps = { key: keyPrefix + ".state.icon", size: 14 };
    if (phase === "offline" || phase === "no-plan" || phase === "no-pass") iconProps.color = "text-weaker";
    else iconProps.tone = "warning";
    return ui.frame(
      { key: keyPrefix + ".state", direction: "col", w: "full", pad: 12, gap: 8, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1 },
      [
        ui.text(title, { key: keyPrefix + ".name", size: 13, weight: "semibold", color: "text-strong", noWrap: true }),
        ui.row({ key: keyPrefix + ".state.row", gap: 8, align: "center", w: "full" }, [
          ui.icon(icon, iconProps),
          ui.text(statusText, { key: keyPrefix + ".state.text", size: 11.5, color: "text-weak", wrap: true, grow: 1, lineHeight: 16 }),
        ]),
      ],
    );
  }

  function providerSummaryCard(opts) {
    const summary = opts.summary;
    const keyPrefix = opts.keyPrefix;
    const binding = summary.binding;
    const headChildren = [
      ui.row({ key: keyPrefix + ".head.row", gap: 8, align: "center", w: "full" }, [
        ui.text(opts.title, { key: keyPrefix + ".name", size: 13, weight: "semibold", color: "text-strong", grow: 1, noWrap: true }),
        summary.plan ? ui.badge({ key: keyPrefix + ".plan", text: summary.plan, variant: "neutral" }) : null,
        badgeNode(keyPrefix + ".badge", opts.badge),
        binding && binding.left != null ? ui.text(binding.left + "% left", {
          key: keyPrefix + ".binding",
          size: 12.5,
          weight: "semibold",
          color: binding.tone,
          tabular: true,
          mono: true,
          noWrap: true,
        }) : null,
      ].filter(Boolean)),
    ].filter(Boolean);
    if (opts.statusText) {
      headChildren.push(ui.text(opts.statusText, { key: keyPrefix + ".status", size: 11, color: "text-weaker", wrap: true, lineHeight: 15 }));
    }
    if (summary.creditNotice && summary.creditNotice.text) {
      headChildren.push(
        ui.row({ key: keyPrefix + ".credit.row", gap: 6, align: "center", w: "full" }, [
          ui.icon(summary.creditNotice.tone === "status-danger" ? "warning" : "info", { key: keyPrefix + ".credit.icon", size: 12, tone: toneName(summary.creditNotice.tone) }),
          ui.text(summary.creditNotice.text, { key: keyPrefix + ".credit.text", size: 11, color: summary.creditNotice.tone === "status-danger" ? "status-danger" : "text-weak", wrap: true, grow: 1, lineHeight: 15 }),
        ]),
      );
    }
    const headerBlock = ui.col({ key: keyPrefix + ".head", w: "full", pad: 12, gap: 8 }, headChildren);

    const rowChildren = [headerBlock, ui.divider({ key: keyPrefix + ".div", color: "border-weak" })];
    summary.rows.forEach((item, index) => {
      if (index > 0) rowChildren.push(ui.divider({ key: keyPrefix + ".row.div." + item.key, color: "border-weak" }));
      rowChildren.push(
        ui.col({ key: keyPrefix + ".row." + item.key, w: "full", pad: 12, gap: 8 }, [
          ui.row({ key: keyPrefix + ".row." + item.key + ".top", gap: 8, align: "center", w: "full" }, [
            ui.box({ key: keyPrefix + ".row." + item.key + ".dot", w: 8, h: 8, radius: 4, fill: item.tone }),
            ui.text(item.label, { key: keyPrefix + ".row." + item.key + ".label", size: 13, weight: "medium", color: "text-base", grow: 1, noWrap: true }),
            item.limited ? ui.badge({ key: keyPrefix + ".row." + item.key + ".limited", text: opts.limitedBadgeText || "Exhausted", variant: "danger" }) : null,
            item.left != null ? ui.text(item.left + "% left", { key: keyPrefix + ".row." + item.key + ".left", size: 12.5, weight: "semibold", color: item.tone, tabular: true, mono: true, noWrap: true }) : null,
          ].filter(Boolean)),
          item.left != null
            ? ui.progressBar({ key: keyPrefix + ".row." + item.key + ".bar", value: item.left, max: 100, tone: toneName(item.tone), height: 4, label: item.help })
            : null,
          ui.row({ key: keyPrefix + ".row." + item.key + ".bottom", gap: 8, align: "center", w: "full" }, [
            ui.text(item.reset, { key: keyPrefix + ".row." + item.key + ".reset", size: 11, color: "text-weaker", grow: 1, noWrap: true }),
            item.usedPct != null ? ui.text(item.usedPct + "% used", { key: keyPrefix + ".row." + item.key + ".used", size: 11, color: "text-weaker", tabular: true, noWrap: true }) : null,
            item.amount ? ui.text(item.amount, { key: keyPrefix + ".row." + item.key + ".amount", size: 11, color: "text-weaker", tabular: true, mono: true, noWrap: true }) : null,
          ].filter(Boolean)),
        ].filter(Boolean)),
      );
    });

    if (opts.footerNote || opts.footerButtonLabel) {
      const footChildren = [];
      if (opts.footerNote) {
        footChildren.push(ui.text(opts.footerNote, { key: keyPrefix + ".foot.note", size: 10.5, color: "text-weaker", wrap: true, lineHeight: 14 }));
      }
      if (opts.footerButtonLabel) {
        footChildren.push(
          ui.row({ key: keyPrefix + ".foot.btnrow", w: "full" }, [
            ui.button({
              key: keyPrefix + ".home.btn",
              text: opts.footerButtonLabel,
              size: "small",
              variant: "ghost",
              help: "Open Nexus Home in your browser",
              onPress: opts.onFooterButton,
            }),
          ]),
        );
      }
      rowChildren.push(ui.divider({ key: keyPrefix + ".foot.div", color: "border-weak" }));
      rowChildren.push(ui.col({ key: keyPrefix + ".foot", w: "full", pad: 10, gap: 6 }, footChildren));
    }

    return ui.frame(
      { key: keyPrefix + ".card", direction: "col", w: "full", gap: 0, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true },
      rowChildren,
    );
  }

  function vercelProviderNode() {
    if (vercelPhase === "no-credential" || vercelPhase === "loading") return null;
    const summary = vercelUsage ? L.vercelSummary(vercelUsage, Date.now()) : null;
    if (!summary) {
      if (!vercelStatusText) return null;
      return providerStateCard("gou.vercel", "Vercel", vercelPhase, vercelStatusText);
    }
    return providerSummaryCard({
      keyPrefix: "gou.vercel",
      title: "Vercel",
      summary,
      badge: vercelBadge(),
      statusText: vercelStatusText,
      limitedBadgeText: "Exhausted",
    });
  }

  function nexusProviderNode() {
    if (nexusPhase === "no-credential" || nexusPhase === "loading") return null;
    const summary = nexusUsage ? L.nexus.nexusSummary(nexusUsage, Date.now()) : null;
    if (!summary) {
      if (!nexusStatusText) return null;
      return providerStateCard("gou.nexus", "Nexus Fireworks", nexusPhase, nexusStatusText);
    }
    return providerSummaryCard({
      keyPrefix: "gou.nexus",
      title: "Nexus Fireworks",
      summary,
      badge: nexusStale ? { text: "Stale", variant: "warning" } : null,
      statusText: nexusStatusText,
      limitedBadgeText: "Limit reached",
      footerNote: "Fireworks models · usage can lag a few minutes",
      footerButtonLabel: "Open Nexus Home",
      onFooterButton: () => openExternalUrl(L.nexus.NEXUS_HOME_URL),
    });
  }

  function renderOtherProvidersSection() {
    const cards = [vercelProviderNode(), nexusProviderNode()].filter(Boolean);
    if (!cards.length) return null;
    return ui.col({ key: "gou.other", w: "full", gap: 8 }, [
      ui.text("Other providers", { key: "gou.other.title", size: 12, color: "text-weak", weight: "medium" }),
      ui.col({ key: "gou.other.cards", w: "full", gap: 12 }, cards),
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
    const other = renderOtherProvidersSection();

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
        description: "Refresh OpenCode Go and provider usage meters",
        keywords: "go usage refresh allowance limits vercel nexus fireworks",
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
  pollNexus();
  spawn(() => refreshNexus(true));
});
