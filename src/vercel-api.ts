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
  key: "window" | "monthly"
  label: string
  short: string
  left: number | null
  usedPct: number | null
  tone: VercelTone
  limited: boolean
  resetAt: number | null
  amount: string
  help: string
}
export type VercelSummary = { plan: string; rows: VercelSummaryRow[]; binding: VercelSummaryRow }

export class VercelHttpError extends Error {
  status: number
  constructor(status: number) {
    super(`Vercel usage HTTP ${status}`)
    this.name = "VercelHttpError"
    this.status = status
  }
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

export function toneForVercel(left: number, limited: boolean): VercelTone {
  if (limited || left <= 20) return "status-danger"
  if (left <= 50) return "status-warning"
  return "status-success"
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.00"
  return "$" + (Math.round(value * 100) / 100).toFixed(2)
}

function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null
  const amount = Number(text)
  return Number.isFinite(amount) && amount >= 0 ? amount : null
}

function parsePositiveAmount(value: unknown): number | null {
  const amount = parseAmount(value)
  return amount != null && amount > 0 ? amount : null
}

function parseResetTime(value: unknown): number | null {
  if (typeof value !== "string") return null
  const time = Date.parse(value)
  return Number.isFinite(time) && time > 0 ? time : null
}

export function parseVercelCredits(raw: unknown): VercelCreditsResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "invalid" }
  const body = raw as Record<string, unknown>
  const pass = body.token_pass
  if (pass == null) return { kind: "no-pass" }
  if (typeof pass !== "object" || Array.isArray(pass)) return { kind: "invalid" }
  const tp = pass as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(tp, "remaining")) return { kind: "invalid" }
  if (tp.remaining == null) return { kind: "unavailable" }
  const remaining = parseAmount(tp.remaining)
  if (remaining == null) return { kind: "invalid" }
  const resetsAt = parseResetTime(tp.resets_at)
  if (!resetsAt) return { kind: "invalid" }

  let granted: number | null = null
  if (tp.granted !== undefined && tp.granted !== null) {
    granted = parsePositiveAmount(tp.granted)
    if (granted == null) return { kind: "invalid" }
  }

  let rawWindow: { limit: number; used: number; windowResetsAt: number | null } | null = null
  if (tp.window != null) {
    if (typeof tp.window !== "object" || Array.isArray(tp.window)) return { kind: "invalid" }
    const w = tp.window as Record<string, unknown>
    const limit = parsePositiveAmount(w.limit)
    if (limit == null) return { kind: "invalid" }
    const used = parseAmount(w.used)
    if (used == null) return { kind: "invalid" }
    let windowResetsAt: number | null = null
    if (w.resets_at !== undefined && w.resets_at !== null) {
      windowResetsAt = parseResetTime(w.resets_at)
      if (!windowResetsAt) return { kind: "invalid" }
    }
    rawWindow = { limit, used, windowResetsAt }
  }

  if (granted == null && rawWindow) granted = rawWindow.limit * 5
  const monthlyLeft = granted != null ? Math.round(clampPercent((remaining / granted) * 100)) : null
  const monthlyLimited = remaining <= 0 || (monthlyLeft != null && monthlyLeft <= 0)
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
    const limited = rawWindow.used >= rawWindow.limit || monthlyLimited || left <= 0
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
    usage: { plan: rawWindow ? "Token Pass" : "Token Pass Plus", monthly, window },
  }
}

function summaryRow(key: "window" | "monthly", label: string, short: string, left: number | null, limited: boolean, resetAt: number | null, amount: string): VercelSummaryRow {
  const rounded = left == null ? null : Math.round(left)
  const tone = rounded == null ? "status-success" : toneForVercel(rounded, limited)
  const help = rounded == null ? `${label}: ${amount}` : `${label}: ${rounded}% left · ${limited ? "exhausted · " : ""}${amount}`
  return { key, label, short, left: rounded, usedPct: rounded == null ? null : 100 - rounded, tone, limited, resetAt, amount, help }
}

export function vercelSummary(usage: VercelUsage, _now = Date.now()): VercelSummary {
  const rows: VercelSummaryRow[] = []
  if (usage.window) {
    rows.push(summaryRow("window", "5-hour", "5h", usage.window.left, usage.window.limited, usage.window.resetAt, formatUsd(usage.window.usedAmount) + " used"))
  }
  rows.push(summaryRow("monthly", "Monthly", "Mo", usage.monthly.left, usage.monthly.limited, usage.monthly.resetsAt, formatUsd(usage.monthly.remaining) + " left"))
  const binding = rows.reduce((best, item) => {
    if (item.limited && !best.limited) return item
    if (best.limited && !item.limited) return best
    const a = item.left == null ? Infinity : item.left
    const b = best.left == null ? Infinity : best.left
    return a < b ? item : best
  }, rows[0])
  return { plan: usage.plan, rows, binding }
}

export async function readVercelCredits(key: string, signal: AbortSignal): Promise<VercelCreditsResult> {
  const response = await fetch("https://ai-gateway.vercel.sh/v1/credits", {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal,
  })
  if (!response.ok) throw new VercelHttpError(response.status)
  const body: unknown = await response.json()
  return parseVercelCredits(body)
}

export async function resolveVercelKey(
  env: Record<string, string | undefined>,
  savedKey: string | undefined,
  readCredential: (signal: AbortSignal) => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const envKey = env.OPENCODE_VERCEL_USAGE_KEY || env.AI_GATEWAY_API_KEY || env.VERCEL_OIDC_TOKEN
  if (envKey) return envKey
  if (savedKey) return savedKey
  return readCredential(signal)
}
