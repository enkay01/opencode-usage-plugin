"use strict";

const V = require("./vercel-usage");
const N = require("./nexus-usage");

// Pure helpers shared by the Rune desktop plugin and its tests.
// No host APIs are used here.

const WINDOWS = [
  { key: "rolling", label: "5-hour", short: "5h" },
  { key: "weekly", label: "Weekly", short: "Wk" },
  { key: "monthly", label: "Monthly", short: "Mo" },
];

function clampPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function remaining(meter) {
  if (!meter || typeof meter.percent !== "number") return 0;
  return clampPercent(100 - meter.percent);
}

// Thresholds for the remaining allowance. The ring and its number share the tone.
function toneFor(percentLeft, limited) {
  if (limited || percentLeft <= 20) return "status-danger";
  if (percentLeft <= 50) return "status-warning";
  return "status-success";
}

function badgeVariantFor(percentLeft, limited) {
  const tone = toneFor(percentLeft, limited);
  if (tone === "status-danger") return "danger";
  if (tone === "status-warning") return "warning";
  return "success";
}

function shortReset(at, now = Date.now()) {
  const minutes = Math.max(0, Math.ceil((at - now) / 60000));
  if (minutes === 0) return "reset due";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

function resetIn(at, now = Date.now()) {
  const minutes = Math.max(0, Math.ceil((at - now) / 60000));
  if (minutes === 0) return "reset due";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `resets in ${days}d ${hours}h`;
  if (hours) return `resets in ${hours}h ${minutes % 60}m`;
  return `resets in ${minutes}m`;
}

function parseMeter(meter) {
  if (!meter || typeof meter !== "object") return null;
  const percent = meter.percent;
  const limited = meter.limited;
  const resetsAt = meter.resetsAt;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  if (typeof limited !== "boolean") return null;
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  return { percent, limited, resetsAt: Math.floor(resetsAt) };
}

// Parses the server's GET /api/experimental/usage/limits body. The server wraps the
// payload in { data } (and the fixture form may not), so accept both shapes.
function parseLimits(raw) {
  if (raw == null) return { kind: "signed-out" };
  if (typeof raw !== "object") return { kind: "invalid" };
  if (raw.workspace == null && Object.prototype.hasOwnProperty.call(raw, "data")) {
    if (raw.data == null) return { kind: "signed-out" };
    if (typeof raw.data !== "object") return { kind: "invalid" };
  }
  const body = raw.workspace == null && raw.data != null && typeof raw.data === "object" ? raw.data : raw;
  if (body == null) return { kind: "signed-out" };
  if (typeof body !== "object") return { kind: "invalid" };
  const workspace =
    body.workspace && typeof body.workspace === "object"
      ? {
          name: typeof body.workspace.name === "string" ? body.workspace.name : null,
          url: typeof body.workspace.usageURL === "string" ? body.workspace.usageURL : null,
        }
      : null;
  if (body.go == null) return { kind: "no-go", workspace };
  if (typeof body.go !== "object") return { kind: "invalid" };
  const rolling = parseMeter(body.go.rolling);
  const weekly = parseMeter(body.go.weekly);
  const monthly = parseMeter(body.go.monthly);
  if (!rolling || !weekly || !monthly) return { kind: "invalid" };
  return { kind: "ready", usage: { rolling, weekly, monthly }, workspace };
}

function windowSummary(item, meter, now = Date.now()) {
  const left = Math.round(remaining(meter));
  const tone = toneFor(left, meter.limited);
  return {
    key: item.key,
    label: item.label,
    short: item.short,
    left,
    tone,
    limited: !!meter.limited,
    reset: resetIn(meter.resetsAt, now),
    shortReset: shortReset(meter.resetsAt, now),
    help: `${item.label}: ${left}% left · ${meter.limited ? "rate-limited · " : ""}${resetIn(meter.resetsAt, now)}`,
  };
}


module.exports = {
  WINDOWS,
  clampPercent,
  remaining,
  toneFor,
  badgeVariantFor,
  shortReset,
  resetIn,
  parseMeter,
  parseLimits,
  windowSummary,
  parseAmount: V.parseAmount,
  parseVercelCredits: V.parseVercelCredits,
  formatUsd: V.formatUsd,
  vercelSummary: V.vercelSummary,
  nexus: N,
};
