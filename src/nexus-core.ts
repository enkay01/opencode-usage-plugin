// Shared Nexus Fireworks (Fireworks Nexus plan) parser, summary, and OpenCode
// config key helpers (single source of truth).
// Desktop CJS helpers in gui/nexus-usage.js are generated from this file.
// Pure functions only: no host APIs, no filesystem, no network.

export type NexusTone = "status-success" | "status-warning" | "status-danger"
export type NexusWindowUsage = { usedPercent: number; resetsAt: number | null }
export type NexusPlanUsage = {
  monthly: NexusWindowUsage | null
  window: NexusWindowUsage | null
  overageStatus: string | null
}
export type NexusAccountStanding = { suspendState: string | null; ownsWallet: boolean | null }
export type NexusPlanInfo = { tier: string; state: string }
export type NexusCreditNotice = {
  text: string
  tone: NexusTone
  billingUrl: string
}
export type NexusWindowItem = {
  left: number
  resetsAt: number | null
  limited: boolean
  usedPercent: number
}
export type NexusUsage = {
  plan: string
  planState: string
  monthly: NexusWindowItem | null
  window: NexusWindowItem | null
  overageStatus: string | null
  creditNotice: NexusCreditNotice | null
}
export type NexusSummaryRow = {
  key: string
  label: string
  short: string
  left: number | null
  usedPct: number | null
  tone: NexusTone
  limited: boolean
  reset: string
  shortReset: string
  help: string
  amount: string
  resetAt: number | null
}
export type NexusSummary = {
  plan: string
  rows: NexusSummaryRow[]
  binding: NexusSummaryRow | null
  creditNotice: NexusCreditNotice | null
}
export type NexusPlanUsageResult =
  | { kind: "ready"; usage: NexusPlanUsage }
  | { kind: "unavailable" }
  | { kind: "invalid" }
export type NexusKeySpec =
  | { kind: "literal"; key: string; providerId: string }
  | { kind: "env"; envName: string; providerId: string }
export type NexusIdentity = { accountId: string; userId: string; userName: string }

export const NEXUS_DEFAULT_BASE_URL = "https://api.fireworks.ai"
export const NEXUS_BILLING_URL = "https://nexus.fireworks.ai/settings/billing"
export const NEXUS_HOME_URL = "https://nexus.fireworks.ai/home"

const FIREWORKS_PROVIDER_IDS = ["nexus-fireworks", "fireworks-ai", "fireworks"]
const FIREWORKS_GATEWAY_HOST = "api.fireworks.ai"
const KNOWN_OVERAGE_STATUSES = new Set([
  "OVERAGE_STATUS_UNSPECIFIED",
  "OVERAGE_STATUS_ACTIVE",
  "OVERAGE_STATUS_DISABLED",
])
const IN_FORCE_STATES = new Set(["ACTIVE", "CANCELING"])
const ATTRIBUTION_REFERER = /^(?:nexus|fireconnect)\/(?:unknown|v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/
const USER_RESOURCE_RE = /^accounts\/([^/\s]+)\/users\/([^/\s]+)$/
const ENV_REF_RE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/
const ID_SEGMENT_RE = /^[A-Za-z0-9_-]+$/

const TIER_LABELS: Record<string, string> = {
  PRO: "Pro",
  MAX: "Max",
  ULTRA: "Ultra",
  TEAM: "Team",
  TEAMS: "Team",
  ENTERPRISE: "Enterprise",
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === "object" && !Array.isArray(value)
}

export function clampPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

export function toneForNexus(left: number, limited: boolean): NexusTone {
  if (limited || left <= 20) return "status-danger"
  if (left <= 50) return "status-warning"
  return "status-success"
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

export function headerValue(headers: unknown, name: string): string {
  if (headers && typeof (headers as { get?: unknown }).get === "function") {
    const v = (headers as { get(n: string): unknown }).get(name)
    return typeof v === "string" ? v.trim() : ""
  }
  if (isPlainObject(headers)) {
    const target = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target) {
        const value = headers[key]
        return typeof value === "string" ? value.trim() : ""
      }
    }
  }
  return ""
}

// Retry-After header: either delta-seconds or an HTTP date. Clamped to [0, maxMs].
export function parseRetryAfterMs(value: unknown, now = Date.now(), maxMs = 15 * 60 * 1000): number | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text) return null
  if (/^\d+$/.test(text)) {
    return Math.min(maxMs, Number(text) * 1000)
  }
  const at = Date.parse(text)
  if (Number.isFinite(at)) return Math.min(maxMs, Math.max(0, at - now))
  return null
}

function isAllowedGatewayUrl(raw: unknown): boolean {
  try {
    const url = new URL(String(raw))
    if (url.username || url.password) return false
    if (url.protocol === "https:") return true
    if (url.protocol === "http:") {
      const host = url.hostname.toLowerCase()
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]"
    }
    return false
  } catch {
    return false
  }
}

// Mirrors Nexus CLI's NEXUS_GATEWAY_URL override and HTTPS guard.
// Returns "" when an override is present but insecure or invalid.
export function nexusGatewayBase(env?: Record<string, string | undefined>): string {
  const override = env && typeof env.NEXUS_GATEWAY_URL === "string" ? env.NEXUS_GATEWAY_URL.trim() : ""
  const candidate = override || NEXUS_DEFAULT_BASE_URL
  if (!isAllowedGatewayUrl(candidate)) return ""
  return candidate.replace(/\/+$/, "")
}

// Exact Nexus/FireConnect attribution used to tell a Nexus-written legacy
// provider from a hand-written Fireworks provider.
export function isNexusAttributionHeader(headers: unknown): boolean {
  if (!isPlainObject(headers)) return false
  for (const name of Object.keys(headers)) {
    const value = headers[name]
    if (typeof value !== "string") continue
    if (name.toLowerCase() === "http-referer" && ATTRIBUTION_REFERER.test(value.trim())) return true
    if (name.toLowerCase() === "user-agent" && /^(?:fireconnect|nexus)\/(?:unknown|\d+\.\d+\.\d+)$/i.test(value.trim())) return true
  }
  return false
}

// Whether a provider entry's configured base URL sends requests to Fireworks.
export function sendsToFireworks(baseURL: unknown): boolean {
  if (baseURL === undefined || baseURL === null || baseURL === "") return true
  try {
    const url = new URL(String(baseURL))
    const host = url.hostname.toLowerCase()
    return url.protocol === "https:" && (host === FIREWORKS_GATEWAY_HOST || host.endsWith("." + FIREWORKS_GATEWAY_HOST))
  } catch {
    return false
  }
}

function remapRetiredFireworksProviderId(config: Record<string, any>, id: string | undefined): string | undefined {
  if (
    id === "fireworks" &&
    !(config.provider && config.provider.fireworks) &&
    !(config.providers && config.providers.fireworks) &&
    ((config.provider && config.provider["fireworks-ai"]) || (config.providers && config.providers["fireworks-ai"]))
  ) {
    return "fireworks-ai"
  }
  return id
}

export function ownsNexusFireworksProvider(config: unknown, id: string): boolean {
  if (!isPlainObject(config) || !FIREWORKS_PROVIDER_IDS.includes(id)) return false
  const native = config.providers && config.providers[id]
  const legacy = config.provider && config.provider[id]
  if (id === "nexus-fireworks") return Boolean(native || legacy)
  const headers = native ? native.headers : legacy && legacy.options && legacy.options.headers
  return isNexusAttributionHeader(headers)
}

export function nexusProviderSettings(config: unknown, id: string): Record<string, any> | undefined {
  if (!isPlainObject(config) || !id) return undefined
  const native = config.providers && config.providers[id]
  if (isPlainObject(native)) return native.settings
  const legacy = config.provider && config.provider[id]
  if (!isPlainObject(legacy)) return undefined
  const options = isPlainObject(legacy.options) ? legacy.options : undefined
  const optionBase = options && typeof options.baseURL === "string" ? options.baseURL : ""
  const baseURL = optionBase.trim()
    ? optionBase
    : typeof legacy.api === "string" && legacy.api.trim()
      ? legacy.api
      : undefined
  return baseURL !== undefined ? { ...(options || {}), baseURL } : options
}

function nexusProviderEndpoints(config: Record<string, any>, id: string): string[] {
  if (!config || !id) return []
  const native = config.providers && config.providers[id]
  if (isPlainObject(native)) {
    const url = native.settings && native.settings.baseURL
    return typeof url === "string" && url.trim() ? [url.trim()] : []
  }
  const legacy = config.provider && config.provider[id]
  if (!isPlainObject(legacy)) return []
  return [legacy.api, legacy.options && legacy.options.baseURL]
    .filter((url: unknown) => typeof url === "string" && url.trim())
    .map((url: string) => url.trim())
}

function nexusProviderSendsToFireworks(config: Record<string, any>, id: string): boolean {
  const endpoints = nexusProviderEndpoints(config, id)
  return endpoints.every((url) => sendsToFireworks(url))
}

// Finds the Fireworks key configured for OpenCode, following Nexus's own
// OpenCode plugin rules: model prefix first, then nexus-fireworks, then legacy
// IDs with Nexus attribution; v2 providers[id] over v1 provider[id]; literal
// fw_ keys (or {env:NAME} references) only when baseURL targets Fireworks.
export function findNexusKeySpec(config: unknown): NexusKeySpec | null {
  if (!isPlainObject(config)) return null
  const model = typeof config.model === "string" ? config.model : ""
  const selectedRaw = FIREWORKS_PROVIDER_IDS.find((id) => model.startsWith(id + "/"))
  const selected = remapRetiredFireworksProviderId(config, selectedRaw)
  const order: string[] = []
  for (const id of [selected, "nexus-fireworks", ...FIREWORKS_PROVIDER_IDS]) {
    if (id && !order.includes(id)) order.push(id)
  }
  for (const id of order) {
    if (!ownsNexusFireworksProvider(config, id)) continue
    if (!nexusProviderSendsToFireworks(config, id)) continue
    const settings = nexusProviderSettings(config, id)
    const rawKey = settings && settings.apiKey
    if (typeof rawKey !== "string" || !rawKey.trim()) continue
    const trimmed = rawKey.trim()
    if (trimmed.startsWith("fw_")) return { kind: "literal", key: trimmed, providerId: id }
    const envMatch = ENV_REF_RE.exec(trimmed)
    if (envMatch) return { kind: "env", envName: envMatch[1], providerId: id }
  }
  return null
}

// Strips // and /* */ comments outside string literals so opencode.jsonc parses
// with JSON.parse without corrupting URLs like "https://api.fireworks.ai".
export function stripJsonComments(text: string): string {
  const src = String(text || "")
  let out = ""
  let inString = false
  let quote = ""
  let escape = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (lineComment) {
      if (ch === "\n") {
        lineComment = false
        out += ch
      }
      continue
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false
        i++
      } else if (ch === "\n") {
        out += "\n"
      }
      continue
    }
    if (inString) {
      out += ch
      if (escape) {
        escape = false
      } else if (ch === "\\") {
        escape = true
      } else if (ch === quote) {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      quote = ch
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      lineComment = true
      i++
      continue
    }
    if (ch === "/" && next === "*") {
      blockComment = true
      i++
      continue
    }
    out += ch
  }
  // Remove trailing commas outside strings (JSONC allows them).
  let cleaned = ""
  inString = false
  escape = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]
    if (inString) {
      cleaned += ch
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j])) j++
      if (out[j] === "}" || out[j] === "]") continue
    }
    cleaned += ch
  }
  return cleaned
}

function mergeProviderMap(base: unknown, incoming: unknown): Record<string, any> {
  const out: Record<string, any> = { ...(isPlainObject(base) ? base : {}) }
  if (!isPlainObject(incoming)) return out
  for (const id of Object.keys(incoming)) {
    const entry = incoming[id]
    const prev = out[id]
    if (isPlainObject(prev) && isPlainObject(entry)) {
      const merged: Record<string, any> = { ...prev, ...entry }
      if (isPlainObject(prev.options) || isPlainObject(entry.options)) {
        merged.options = { ...(prev.options || {}), ...(entry.options || {}) }
      }
      if (isPlainObject(prev.settings) || isPlainObject(entry.settings)) {
        merged.settings = { ...(prev.settings || {}), ...(entry.settings || {}) }
      }
      if (isPlainObject(prev.headers) || isPlainObject(entry.headers)) {
        merged.headers = { ...(prev.headers || {}), ...(entry.headers || {}) }
      }
      out[id] = merged
    } else {
      out[id] = entry
    }
  }
  return out
}

// Merges parsed OpenCode config documents in ascending precedence order
// (the order reported by "opencode debug config").
export function mergeOpencodeConfigs(docs: unknown[]): Record<string, any> {
  let acc: Record<string, any> = { provider: {}, providers: {} }
  if (!Array.isArray(docs)) return acc
  for (const doc of docs) {
    if (!isPlainObject(doc)) continue
    const next: Record<string, any> = {}
    if (typeof doc.model === "string" && doc.model.trim()) next.model = doc.model
    next.provider = mergeProviderMap(acc.provider, doc.provider)
    next.providers = mergeProviderMap(acc.providers, doc.providers)
    acc = { ...acc, ...next }
  }
  return acc
}

export function parseUserResourceName(value: unknown): NexusIdentity | null {
  if (typeof value !== "string") return null
  const match = USER_RESOURCE_RE.exec(value.trim())
  if (!match) return null
  return { accountId: match[1], userId: match[2], userName: "accounts/" + match[1] + "/users/" + match[2] }
}

export function isValidIdSegment(value: unknown): boolean {
  return typeof value === "string" && ID_SEGMENT_RE.test(value)
}

// Nexus CLI treats 4xx (except 408 and 429) as a definite refusal.
export function isNexusDefiniteRefusal(status: number): boolean {
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429
}

// Raw usedPercent >= 100 means the plan cap is actually reached (99.6% is not capped).
export function isNexusLimitReached(usedPercent: unknown): boolean {
  return typeof usedPercent === "number" && Number.isFinite(usedPercent) && usedPercent >= 100
}

function parseWindowUsage(raw: unknown): NexusWindowUsage | null {
  if (!isPlainObject(raw)) return null
  const usedPercent = raw.usedPercent
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return null
  let resetsAt: number | null = null
  if (typeof raw.endTime === "string" && raw.endTime.trim()) {
    const t = Date.parse(raw.endTime)
    if (Number.isFinite(t) && t > 0) resetsAt = t
  }
  return { usedPercent, resetsAt }
}

export function parseNexusPlanUsage(raw: unknown): NexusPlanUsageResult {
  if (!isPlainObject(raw)) return { kind: "invalid" }
  const monthly = parseWindowUsage(raw.monthly)
  const window = parseWindowUsage(raw.rollingWindow)
  if (!monthly && !window) return { kind: "unavailable" }
  const overageStatus = typeof raw.overageStatus === "string" && KNOWN_OVERAGE_STATUSES.has(raw.overageStatus)
    ? raw.overageStatus
    : null
  return { kind: "ready", usage: { monthly, window, overageStatus } }
}

export function parseNexusAccount(raw: unknown): NexusAccountStanding | null {
  if (!isPlainObject(raw)) return null
  const suspendState = typeof raw.suspendState === "string" && raw.suspendState.trim() !== ""
    ? raw.suspendState.trim()
    : null
  let ownsWallet: boolean | null = null
  if (typeof raw.organization === "string") {
    ownsWallet = raw.organization.trim() === ""
  } else if (raw.organization === undefined) {
    ownsWallet = true
  }
  return { suspendState, ownsWallet }
}

export function parseNexusPlans(raw: unknown): NexusPlanInfo | null {
  const plans = isPlainObject(raw) && Array.isArray(raw.nexusPlans) ? raw.nexusPlans : []
  if (!plans.length) return null
  const plan =
    plans.find((p) => p && IN_FORCE_STATES.has(p.state)) ||
    plans.find((p) => p && p.state !== "ENDED") ||
    plans[0]
  if (!plan || typeof plan !== "object") return null
  const tier = typeof plan.tier === "string" ? plan.tier.trim() : ""
  const state = typeof plan.state === "string" ? plan.state.trim() : ""
  return { tier, state }
}

function titleCaseCode(value: string): string {
  const clean = String(value || "").trim()
  if (!clean) return ""
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase()
}

export function nexusPlanLabel(planInfo: NexusPlanInfo | null | undefined): string {
  if (!planInfo || !planInfo.tier) return "Nexus"
  const base = TIER_LABELS[planInfo.tier] || titleCaseCode(planInfo.tier)
  const state = planInfo.state || ""
  if (!state || state === "ACTIVE") return base
  if (state === "CANCELING") return base + " · Canceling"
  return base + " · " + titleCaseCode(state)
}

export function resolveNexusStanding(input?: {
  overageStatus?: string | null
  suspendState?: string | null
  ownsWallet?: boolean | null
}): "available" | "depleted" | "unavailable" | "unconfirmed" {
  const options = isPlainObject(input) ? input : {}
  const overageStatus = options.overageStatus || null
  const suspendState = options.suspendState || null
  const ownsWallet = options.ownsWallet === undefined ? null : options.ownsWallet
  if (overageStatus === "OVERAGE_STATUS_ACTIVE") {
    if (ownsWallet === false) return "unavailable"
    if (ownsWallet === null || suspendState === null) return "unconfirmed"
    if (suspendState === "CREDIT_DEPLETED") return "depleted"
    if (suspendState !== "UNSUSPENDED") return "unavailable"
    return "available"
  }
  if (overageStatus === "OVERAGE_STATUS_DISABLED") return "unavailable"
  return "unconfirmed"
}

export function resolveNexusCreditNotice(usage: NexusPlanUsage, account: NexusAccountStanding | null): NexusCreditNotice | null {
  if (!usage) return null
  let limitLabel = ""
  if (usage.monthly && isNexusLimitReached(usage.monthly.usedPercent)) {
    limitLabel = "Monthly limit"
  } else if (usage.window && isNexusLimitReached(usage.window.usedPercent)) {
    limitLabel = "5-hour limit"
  } else {
    return null
  }
  const standing = resolveNexusStanding({
    overageStatus: usage.overageStatus,
    suspendState: account ? account.suspendState : null,
    ownsWallet: account ? account.ownsWallet : null,
  })
  if (standing === "available") {
    return { text: limitLabel + " reached · using wallet credits", tone: "status-warning", billingUrl: "" }
  }
  if (standing === "depleted") {
    return { text: limitLabel + " reached · credits used up", tone: "status-danger", billingUrl: NEXUS_BILLING_URL }
  }
  return null
}

function windowSummaryItem(item: NexusWindowUsage | null): NexusWindowItem | null {
  if (!item) return null
  const limited = isNexusLimitReached(item.usedPercent)
  const left = Math.round(clampPercent(100 - item.usedPercent))
  return { left, resetsAt: item.resetsAt, limited, usedPercent: item.usedPercent }
}

export function buildNexusUsage(planUsage: NexusPlanUsage, account: NexusAccountStanding | null, planInfo: NexusPlanInfo | null): NexusUsage {
  return {
    plan: nexusPlanLabel(planInfo),
    planState: planInfo ? planInfo.state : "",
    monthly: windowSummaryItem(planUsage.monthly),
    window: windowSummaryItem(planUsage.window),
    overageStatus: planUsage.overageStatus || null,
    creditNotice: resolveNexusCreditNotice(planUsage, account || null),
  }
}

// Shared interpretation of already-fetched response bodies so desktop and TUI agree.
export function interpretNexusBodies(
  usageBody: unknown,
  accountBody: unknown,
  planBody: unknown,
): { kind: "ready"; usage: NexusUsage } | { kind: "unavailable" } | { kind: "invalid" } {
  const parsed = parseNexusPlanUsage(usageBody)
  if (parsed.kind !== "ready") return { kind: parsed.kind }
  const account = accountBody != null ? parseNexusAccount(accountBody) : null
  const planInfo = planBody != null ? parseNexusPlans(planBody) : null
  return { kind: "ready", usage: buildNexusUsage(parsed.usage, account, planInfo) }
}

function nexusSummaryRow(key: string, label: string, short: string, item: NexusWindowItem, now: number): NexusSummaryRow {
  const left = item.left
  const limited = !!item.limited
  const tone = toneForNexus(left, limited)
  const resetsAt = item.resetsAt
  const reset = resetsAt == null ? "reset time unavailable" : resetIn(resetsAt, now)
  const shortResetText = resetsAt == null ? "no reset time" : shortReset(resetsAt, now)
  const usedPct = 100 - left
  const help = `${label}: ${left}% left · ${limited ? "limit reached · " : ""}${reset}`
  return { key, label, short, left, usedPct, tone, limited, reset, shortReset: shortResetText, help, amount: "", resetAt: resetsAt }
}

export function nexusSummary(usage: NexusUsage, now = Date.now()): NexusSummary {
  const rows: NexusSummaryRow[] = []
  if (usage.window) {
    rows.push(nexusSummaryRow("window", "5-hour", "5h", usage.window, now))
  }
  if (usage.monthly) {
    rows.push(nexusSummaryRow("monthly", "Monthly", "Mo", usage.monthly, now))
  }
  if (!rows.length) return { plan: usage.plan || "Nexus", rows: [], binding: null, creditNotice: usage.creditNotice || null }
  const binding = rows.reduce((best, item) => {
    if (item.limited && !best.limited) return item
    if (best.limited && !item.limited) return best
    return (item.left ?? Infinity) < (best.left ?? Infinity) ? item : best
  }, rows[0])
  return { plan: usage.plan || "Nexus", rows, binding, creditNotice: usage.creditNotice || null }
}