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
        if (signal && typeof signal.Connect === "function") signal.Connect(() => schedule());
      }
    }
    if (Server && Server.Connected && typeof Server.Connected.Connect === "function") {
      Server.Connected.Connect((connected) => {
        if (connected) schedule();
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

  function headerText() {
    if (workspace && workspace.name) return workspace.name + " · shared Go allowance";
    return "Allowance remaining across models";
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

  function metricColumn(item, opts) {
    return ui.col({ key: "gou.metric." + item.key, align: "center", gap: 5, grow: 1, shrink: true, minW: 0 }, [
      ringBox(item, opts.ringSize, opts.stroke),
      ui.text(item.label, {
        key: "gou.metric." + item.key + ".label",
        size: opts.labelSize,
        weight: "medium",
        color: "text-base",
        noWrap: true,
      }),
      ui.text(item.limited ? "Rate-limited" : opts.resetText(item), {
        key: "gou.metric." + item.key + ".reset",
        size: opts.resetSize,
        color: item.limited ? "status-danger" : "text-weaker",
        noWrap: true,
        help: "Resets " + new Date(usage[item.key].resetsAt).toLocaleString(),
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

  // Sidebar footer: the single persistent meter, shown on Home and in sessions.
  function renderSidebar() {
    const badge = statusBadge();
    const items = summary();
    const rows = [
      ui.row({ key: "gou.sb.head", gap: 7, align: "center", w: "full" }, [
        ui.icon("window-analytics", { key: "gou.sb.icon", size: 14, color: "icon-weak" }),
        ui.text("Go usage", { key: "gou.sb.title", size: 12, weight: "semibold", color: "text-strong", grow: 1, truncate: true }),
        badgeNode("gou.sb.badge", badge),
        refreshButton("gou.sb.refresh"),
      ].filter(Boolean)),
    ];
    if (items.length) {
      rows.push(
        ui.row({ key: "gou.sb.rings", gap: 4, align: "start", justify: "between", w: "full", pt: 2 }, items.map((item) =>
          metricColumn(item, { ringSize: 46, stroke: 3.5, labelSize: 10.5, resetSize: 9.5, resetText: (it) => it.shortReset })
        )),
      );
      if (stale) rows.push(ui.text(statusText, { key: "gou.sb.stale", size: 10, color: "status-warning", wrap: true }));
    } else {
      rows.push(statusLine("gou.sb.status"));
    }
    return ui.col({ key: "gou.sb.wrap", w: "full", pad: 8 }, [
      ui.frame(
        {
          key: "gou.sb.card",
          direction: "col",
          w: "full",
          pad: 12,
          gap: 10,
          radius: 12,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          role: "button",
          focusable: true,
          cursor: "pointer",
          label: "Open Go usage breakdown",
          help: "Open Go usage breakdown",
          hover: "surface-hover",
          onPress: openBreakdown,
        },
        rows,
      ),
    ]);
  }

  // Breakdown panel: the same breakdown layout as the app's Context panel, using the
  // three allowance windows the server reports. No per-model split is invented.
  function renderBreakdown() {
    const badge = statusBadge();
    const items = summary();
    const header = ui.row({ key: "gou.panel.head", gap: 10, align: "center", w: "full" }, [
      ui.col({ key: "gou.panel.titles", gap: 2, grow: 1, shrink: true }, [
        ui.text("Go usage", { key: "gou.panel.title", size: 16, weight: "semibold", color: "text-strong", noWrap: true }),
        ui.text("Remaining OpenCode Go allowance", { key: "gou.panel.sub", size: 11.5, color: "text-weak", truncate: true }),
      ]),
      badgeNode("gou.panel.badge", badge),
      refreshButton("gou.panel.refresh"),
    ].filter(Boolean));

    if (!items.length) {
      return ui.col({ key: "gou.panel", w: "full", h: "full", pad: 16, gap: 14, fill: "bg-base", scrollY: true }, [
        header,
        ui.frame({ key: "gou.panel.state", direction: "col", w: "full", pad: 14, gap: 10, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
          statusLine("gou.panel.status"),
        ]),
      ]);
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
      ]),
      ui.progressBar({ key: "gou.panel.bar", value: constrained.left, max: 100, tone: toneName(constrained.tone), height: 6, label: constrained.help }),
      ui.text(
        "Lowest remaining window. Go allowance is shared across all models.",
        { key: "gou.panel.caption", size: 11.5, color: "text-weak", wrap: true, lineHeight: 16 },
      ),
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

    const legend = ui.row({ key: "gou.panel.legend", gap: 12, align: "center", w: "full", wrap: true }, [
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

    const metaParts = [];
    if (workspace && workspace.name) metaParts.push("Workspace " + workspace.name);
    metaParts.push(stale ? statusText : "Refreshes every 30s and after turns");
    return ui.col({ key: "gou.panel", w: "full", h: "full", pad: 16, gap: 14, fill: "bg-base", scrollY: true }, [
      header,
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
      legend,
      ui.text(metaParts.join(" · "), { key: "gou.panel.meta", size: 11, color: "text-weaker", wrap: true }),
    ]);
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
        id: "go-usage-sidebar",
        at: "sidebar.footer",
        order: 20,
        render: (view, props) =>
          memo(view, "go-usage-sidebar", versionOf(props), () => {
            try {
              return renderSidebar();
            } catch (e) {
              warn("sidebar", e);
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
});
