// Shared Vercel Token Pass parser and summary helpers (single source of truth).
// Desktop CJS helpers in gui/vercel-usage.js are generated from this file.

export type VercelTone = "status-success" | "status-warning" | "status-danger"
export type VercelMonthly = {
  left: number | null
  used: number | null
  resetsAt: number
  remaining: number
  granted: number | null
  limited: boolean
}
export type VercelWindow = {
  left: number
  rawLeft: number
  used: number
  limited: boolean
  capped: boolean
  limit: number
  usedAmount: number
  windowResetsAt: number | null
  resetAt: number | null
}
export type VercelUsage = { plan: string; monthly: VercelMonthly; window: VercelWindow | null }
export type VercelCreditsResult =
  | { kind: "ready"; usage: VercelUsage }
  | { kind: "no-pass" }
  | { kind: "unavailable" }
  | { kind: "invalid" }
export type VercelSummaryRow = {
  key: string
  label: string
  short: string
  left: number | null
  usedPct: number | null
  tone: VercelTone
  limited: boolean
  resetAt: number | null
  reset: string
  shortReset: string
  amount: string
  help: string
}
export type VercelSummary = { plan: string; rows: VercelSummaryRow[]; binding: VercelSummaryRow }

export function clampPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

export function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null
  const amount = Number(text)
  return Number.isFinite(amount) && amount >= 0 ? amount : null
}

export function parsePositiveAmount(value: unknown): number | null {
  const amount = parseAmount(value)
  return amount != null && amount > 0 ? amount : null
}

export function parseResetTime(value: unknown): number | null {
  if (typeof value !== "string") return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

export function toneForVercel(left: number, limited: boolean): VercelTone {
  if (limited || left <= 20) return "status-danger"
  if (left <= 50) return "status-warning"
  return "status-success"
}

export function formatUsd(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "$0.00"
  return "$" + (Math.round(value * 100) / 100).toFixed(2)
}

export function resetIn(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.ceil((at - now) / 60000))
  if (minutes === 0) return "reset due"
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days) return `resets in ${days}d ${hours}h`
  if (hours) return `resets in ${hours}h ${minutes % 60}m`
  return `resets in ${minutes}m`
}

export function shortReset(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.ceil((at - now) / 60000))
  if (minutes === 0) return "reset due"
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days) return `${days}d ${hours}h`
  if (hours) return `${hours}h ${minutes % 60}m`
  return `${minutes}m`
}

// Parses Vercel AI Gateway GET /v1/credits. Amounts are decimal strings in the API.
// Token Pass has a 5-hour window and a monthly window; Token Pass Plus has monthly only.
export function parseVercelCredits(raw: unknown): VercelCreditsResult {
  const obj = raw as Record<string, any> | null | undefined
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { kind: "invalid" }
  const pass = obj.token_pass
  if (pass == null) return { kind: "no-pass" }
  if (typeof pass !== "object" || Array.isArray(pass)) return { kind: "invalid" }
  if (!Object.prototype.hasOwnProperty.call(pass, "remaining")) return { kind: "invalid" }
  if (pass.remaining == null) return { kind: "unavailable" }
  const remaining = parseAmount(pass.remaining)
  if (remaining == null) return { kind: "invalid" }
  const resetsAt = parseResetTime(pass.resets_at)
  if (!resetsAt) return { kind: "invalid" }

  let granted: number | null = null
  if (pass.granted !== undefined && pass.granted !== null) {
    granted = parsePositiveAmount(pass.granted)
    if (granted == null) return { kind: "invalid" }
  }

  let rawWindow: { limit: number; used: number; windowResetsAt: number | null } | null = null
  if (pass.window != null) {
    if (typeof pass.window !== "object" || Array.isArray(pass.window)) return { kind: "invalid" }
    const limit = parsePositiveAmount(pass.window.limit)
    if (limit == null) return { kind: "invalid" }
    const used = parseAmount(pass.window.used)
    if (used == null) return { kind: "invalid" }
    let windowResetsAt: number | null = null
    if (pass.window.resets_at !== undefined && pass.window.resets_at !== null) {
      windowResetsAt = parseResetTime(pass.window.resets_at)
      if (!windowResetsAt) return { kind: "invalid" }
    }
    rawWindow = { limit, used, windowResetsAt }
  }

  if (granted == null && rawWindow) granted = rawWindow.limit * 5
  const monthlyLeft = granted != null ? Math.round(clampPercent((remaining / granted) * 100)) : null
  const monthlyLimited = remaining <= 0
  const monthly: VercelMonthly = {
    left: monthlyLeft,
    used: monthlyLeft == null ? null : 100 - monthlyLeft,
    resetsAt,
    remaining,
    granted,
    limited: monthlyLimited,
  }

  let window: VercelWindow | null = null
  if (rawWindow) {
    const rawLeft = Math.round(clampPercent(((rawWindow.limit - rawWindow.used) / rawWindow.limit) * 100))
    const windowRemaining = Math.max(0, rawWindow.limit - rawWindow.used)
    const capped = monthly.remaining < windowRemaining
    const left = Math.round(clampPercent(((capped ? monthly.remaining : windowRemaining) / rawWindow.limit) * 100))
    const limited = rawWindow.used >= rawWindow.limit
    window = {
      left,
      rawLeft,
      used: Math.round(clampPercent(100 - rawLeft)),
      limited,
      capped,
      limit: rawWindow.limit,
      usedAmount: rawWindow.used,
      windowResetsAt: rawWindow.windowResetsAt,
      resetAt: capped ? resetsAt : rawWindow.windowResetsAt,
    }
  }

  return {
    kind: "ready",
    usage: {
      plan: window ? "Token Pass" : "Token Pass Plus",
      monthly,
      window,
    },
  }
}

function vercelRow(key: string, label: string, short: string, item: { left: number | null; limited: boolean }, resetAt: number | null, amount: string, now: number): VercelSummaryRow {
  const left = item.left
  const limited = !!item.limited
  const tone = left == null ? "status-success" : toneForVercel(left, limited)
  const reset = resetAt == null ? "no active window" : resetIn(resetAt, now)
  const shortResetText = resetAt == null ? "idle" : shortReset(resetAt, now)
  const usedPct = left == null ? null : 100 - left
  const help = left == null
    ? `${label}: ${amount}`
    : `${label}: ${left}% left · ${limited ? "exhausted · " : ""}${reset}`
  return { key, label, short, left, usedPct, tone, limited, reset, shortReset: shortResetText, help, amount, resetAt }
}

export function vercelSummary(usage: VercelUsage, now = Date.now()): VercelSummary {
  const rows: VercelSummaryRow[] = []
  if (usage.window) {
    rows.push(vercelRow("window", "5-hour", "5h", usage.window, usage.window.resetAt, formatUsd(usage.window.usedAmount) + " used", now))
  }
  rows.push(vercelRow("monthly", "Monthly", "Mo", usage.monthly, usage.monthly.resetsAt, formatUsd(usage.monthly.remaining) + " left", now))
  const binding = rows.reduce((best, item) => {
    if (item.limited && !best.limited) return item
    if (best.limited && !item.limited) return best
    const a = item.left == null ? Infinity : item.left
    const b = best.left == null ? Infinity : best.left
    return a < b ? item : best
  }, rows[0])
  return { plan: usage.plan, rows, binding }
}