export type VercelTone = "status-success" | "status-warning" | "status-danger";
export type VercelMonthly = {
  left: number | null;
  used: number | null;
  resetsAt: number;
  remaining: number;
  granted: number | null;
  limited: boolean;
};
export type VercelWindow = {
  left: number;
  rawLeft: number;
  used: number;
  limited: boolean;
  capped: boolean;
  limit: number;
  usedAmount: number;
  windowResetsAt: number | null;
  resetAt: number | null;
};
export type VercelUsage = { plan: string; monthly: VercelMonthly; window: VercelWindow | null };
export type VercelCreditsResult =
  | { kind: "ready"; usage: VercelUsage }
  | { kind: "no-pass" }
  | { kind: "unavailable" }
  | { kind: "invalid" };
export type VercelSummaryRow = {
  key: "window" | "monthly";
  label: string;
  short: string;
  left: number | null;
  usedPct: number | null;
  tone: VercelTone;
  limited: boolean;
  resetAt: number | null;
  reset: string;
  shortReset: string;
  amount: string;
  help: string;
};
export type VercelSummary = { plan: string; rows: VercelSummaryRow[]; binding: VercelSummaryRow };
export function parseVercelCredits(raw: unknown): VercelCreditsResult;
export function vercelSummary(usage: VercelUsage, now?: number): VercelSummary;
export function toneForVercel(left: number, limited: boolean): VercelTone;
export function formatUsd(value: number): string;
export function parseAmount(value: unknown): number | null;
export function clampPercent(value: number): number;
