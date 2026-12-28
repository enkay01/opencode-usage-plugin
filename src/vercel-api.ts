import { parseVercelCredits, vercelSummary, formatUsd, toneForVercel } from "../gui/vercel-usage.cjs"
import type { VercelCreditsResult, VercelMonthly, VercelSummary, VercelSummaryRow, VercelTone, VercelUsage, VercelWindow } from "../gui/vercel-usage.cjs"

export { parseVercelCredits, vercelSummary, formatUsd, toneForVercel }
export type { VercelCreditsResult, VercelMonthly, VercelSummary, VercelSummaryRow, VercelTone, VercelUsage, VercelWindow }

export class VercelHttpError extends Error {
  status: number
  constructor(status: number) {
    super(`Vercel usage HTTP ${status}`)
    this.name = "VercelHttpError"
    this.status = status
  }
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
  for (const value of [env.OPENCODE_VERCEL_USAGE_KEY, env.AI_GATEWAY_API_KEY, env.VERCEL_OIDC_TOKEN]) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  if (savedKey && savedKey.trim()) return savedKey.trim()
  const stored = await readCredential(signal)
  return typeof stored === "string" && stored.trim() ? stored.trim() : undefined
}
