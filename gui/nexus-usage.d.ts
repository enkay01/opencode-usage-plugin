export type NexusTone = "status-success" | "status-warning" | "status-danger";

export type NexusWindowUsage = { usedPercent: number; resetsAt: number | null };
export type NexusPlanUsage = {
  monthly: NexusWindowUsage | null;
  window: NexusWindowUsage | null;
  overageStatus: string | null;
};

export type NexusAccountStanding = { suspendState: string | null; ownsWallet: boolean | null };
export type NexusPlanInfo = { tier: string; state: string };

export type NexusCreditNotice = {
  text: string;
  tone: NexusTone;
  billingUrl: string;
};

export type NexusWindowItem = {
  left: number;
  resetsAt: number | null;
  limited: boolean;
  usedPercent: number;
};

export type NexusUsage = {
  plan: string;
  planState: string;
  monthly: NexusWindowItem | null;
  window: NexusWindowItem | null;
  overageStatus: string | null;
  creditNotice: NexusCreditNotice | null;
};

export type NexusSummaryRow = {
  key: string;
  label: string;
  short: string;
  left: number | null;
  usedPct: number | null;
  tone: NexusTone;
  limited: boolean;
  reset: string;
  shortReset: string;
  help: string;
  amount: string;
  resetAt: number | null;
};

export type NexusSummary = {
  plan: string;
  rows: NexusSummaryRow[];
  binding: NexusSummaryRow | null;
  creditNotice: NexusCreditNotice | null;
};

export type NexusPlanUsageResult =
  | { kind: "ready"; usage: NexusPlanUsage }
  | { kind: "unavailable" }
  | { kind: "invalid" };

export type NexusKeySpec =
  | { kind: "literal"; key: string; providerId: string }
  | { kind: "env"; envName: string; providerId: string };

export type NexusIdentity = { accountId: string; userId: string; userName: string };

export const NEXUS_DEFAULT_BASE_URL: string;
export const NEXUS_BILLING_URL: string;
export const NEXUS_HOME_URL: string;

export function clampPercent(value: number): number;
export function toneForNexus(left: number, limited: boolean): NexusTone;
export function resetIn(at: number, now?: number): string;
export function shortReset(at: number, now?: number): string;
export function headerValue(headers: unknown, name: string): string;
export function parseRetryAfterMs(value: unknown, now?: number, maxMs?: number): number | null;
export function nexusGatewayBase(env?: Record<string, string | undefined>): string;
export function isNexusAttributionHeader(headers: unknown): boolean;
export function sendsToFireworks(baseURL: unknown): boolean;
export function ownsNexusFireworksProvider(config: unknown, id: string): boolean;
export function nexusProviderSettings(config: unknown, id: string): Record<string, any> | undefined;
export function findNexusKeySpec(config: unknown): NexusKeySpec | null;
export function stripJsonComments(text: string): string;
export function mergeOpencodeConfigs(docs: unknown[]): Record<string, any>;
export function parseUserResourceName(value: unknown): NexusIdentity | null;
export function isValidIdSegment(value: unknown): boolean;
export function isNexusDefiniteRefusal(status: number): boolean;
export function isNexusLimitReached(usedPercent: unknown): boolean;
export function parseNexusPlanUsage(raw: unknown): NexusPlanUsageResult;
export function parseNexusAccount(raw: unknown): NexusAccountStanding | null;
export function parseNexusPlans(raw: unknown): NexusPlanInfo | null;
export function nexusPlanLabel(planInfo: NexusPlanInfo | null | undefined): string;
export function resolveNexusStanding(input?: {
  overageStatus?: string | null;
  suspendState?: string | null;
  ownsWallet?: boolean | null;
}): "available" | "depleted" | "unavailable" | "unconfirmed";
export function resolveNexusCreditNotice(usage: NexusPlanUsage, account: NexusAccountStanding | null): NexusCreditNotice | null;
export function buildNexusUsage(
  planUsage: NexusPlanUsage,
  account: NexusAccountStanding | null,
  planInfo: NexusPlanInfo | null,
): NexusUsage;
export function interpretNexusBodies(
  usageBody: unknown,
  accountBody: unknown,
  planBody: unknown,
): { kind: "ready"; usage: NexusUsage } | { kind: "unavailable" } | { kind: "invalid" };
export function nexusSummary(usage: NexusUsage, now?: number): NexusSummary;