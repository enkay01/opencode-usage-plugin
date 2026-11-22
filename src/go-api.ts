import type { GoUsage, Meter } from "./format"

export async function readGoKeyUsage(key: string, signal: AbortSignal): Promise<GoUsage> {
  const response = await fetch("https://opencode.ai/zen/go/v1/usage", {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal,
  })
  if (!response.ok) throw new Error(`Go usage HTTP ${response.status}`)
  const body: unknown = await response.json()
  const usage = (body as { usage?: Record<string, unknown> })?.usage
  function parse(value: unknown): Meter {
    const item = value as { percent?: unknown; resetsAt?: unknown; status?: unknown } | null
    const reset = typeof item?.resetsAt === "string" ? Date.parse(item.resetsAt) : NaN
    if (typeof item?.percent !== "number" || !Number.isFinite(item.percent) || item.percent < 0 || item.percent > 100 || !Number.isFinite(reset)) throw new Error("Invalid Go usage response")
    return { percent: item.percent, resetsAt: reset, limited: item.status === "rate-limited" }
  }
  return { rolling: parse(usage?.rolling), weekly: parse(usage?.weekly), monthly: parse(usage?.monthly) }
}
