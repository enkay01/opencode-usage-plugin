// Generated from src/nexus-core.ts by scripts/build-shared.ts. Do not edit directly.
"use strict";
// Shared Nexus Fireworks (Fireworks Nexus plan) parser, summary, and OpenCode
// config key helpers (single source of truth).
// Desktop CJS helpers in gui/nexus-usage.js are generated from this file.
// Pure functions only: no host APIs, no filesystem, no network.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NEXUS_HOME_URL = exports.NEXUS_BILLING_URL = exports.NEXUS_DEFAULT_BASE_URL = void 0;
exports.clampPercent = clampPercent;
exports.toneForNexus = toneForNexus;
exports.resetIn = resetIn;
exports.shortReset = shortReset;
exports.headerValue = headerValue;
exports.parseRetryAfterMs = parseRetryAfterMs;
exports.nexusGatewayBase = nexusGatewayBase;
exports.isNexusAttributionHeader = isNexusAttributionHeader;
exports.sendsToFireworks = sendsToFireworks;
exports.ownsNexusFireworksProvider = ownsNexusFireworksProvider;
exports.nexusProviderSettings = nexusProviderSettings;
exports.findNexusKeySpec = findNexusKeySpec;
exports.stripJsonComments = stripJsonComments;
exports.mergeOpencodeConfigs = mergeOpencodeConfigs;
exports.parseUserResourceName = parseUserResourceName;
exports.isValidIdSegment = isValidIdSegment;
exports.isNexusDefiniteRefusal = isNexusDefiniteRefusal;
exports.isNexusLimitReached = isNexusLimitReached;
exports.parseNexusPlanUsage = parseNexusPlanUsage;
exports.parseNexusAccount = parseNexusAccount;
exports.parseNexusPlans = parseNexusPlans;
exports.nexusPlanLabel = nexusPlanLabel;
exports.resolveNexusStanding = resolveNexusStanding;
exports.resolveNexusCreditNotice = resolveNexusCreditNotice;
exports.buildNexusUsage = buildNexusUsage;
exports.interpretNexusBodies = interpretNexusBodies;
exports.nexusSummary = nexusSummary;
exports.NEXUS_DEFAULT_BASE_URL = "https://api.fireworks.ai";
exports.NEXUS_BILLING_URL = "https://nexus.fireworks.ai/settings/billing";
exports.NEXUS_HOME_URL = "https://nexus.fireworks.ai/home";
const FIREWORKS_PROVIDER_IDS = ["nexus-fireworks", "fireworks-ai", "fireworks"];
const FIREWORKS_GATEWAY_HOST = "api.fireworks.ai";
const KNOWN_OVERAGE_STATUSES = new Set([
    "OVERAGE_STATUS_UNSPECIFIED",
    "OVERAGE_STATUS_ACTIVE",
    "OVERAGE_STATUS_DISABLED",
]);
const IN_FORCE_STATES = new Set(["ACTIVE", "CANCELING"]);
const ATTRIBUTION_REFERER = /^(?:nexus|fireconnect)\/(?:unknown|v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/;
const USER_RESOURCE_RE = /^accounts\/([^/\s]+)\/users\/([^/\s]+)$/;
const ENV_REF_RE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ID_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const TIER_LABELS = {
    PRO: "Pro",
    MAX: "Max",
    ULTRA: "Ultra",
    TEAM: "Team",
    TEAMS: "Team",
    ENTERPRISE: "Enterprise",
};
function isPlainObject(value) {
    return value != null && typeof value === "object" && !Array.isArray(value);
}
function clampPercent(value) {
    if (typeof value !== "number" || !Number.isFinite(value))
        return 0;
    return Math.max(0, Math.min(100, value));
}
function toneForNexus(left, limited) {
    if (limited || left <= 20)
        return "status-danger";
    if (left <= 50)
        return "status-warning";
    return "status-success";
}
function resetIn(at, now = Date.now()) {
    const minutes = Math.max(0, Math.ceil((at - now) / 60000));
    if (minutes === 0)
        return "reset due";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    if (days)
        return `resets in ${days}d ${hours}h`;
    if (hours)
        return `resets in ${hours}h ${minutes % 60}m`;
    return `resets in ${minutes}m`;
}
function shortReset(at, now = Date.now()) {
    const minutes = Math.max(0, Math.ceil((at - now) / 60000));
    if (minutes === 0)
        return "reset due";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    if (days)
        return `${days}d ${hours}h`;
    if (hours)
        return `${hours}h ${minutes % 60}m`;
    return `${minutes}m`;
}
function headerValue(headers, name) {
    if (headers && typeof headers.get === "function") {
        const v = headers.get(name);
        return typeof v === "string" ? v.trim() : "";
    }
    if (isPlainObject(headers)) {
        const target = name.toLowerCase();
        for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === target) {
                const value = headers[key];
                return typeof value === "string" ? value.trim() : "";
            }
        }
    }
    return "";
}
// Retry-After header: either delta-seconds or an HTTP date. Clamped to [0, maxMs].
function parseRetryAfterMs(value, now = Date.now(), maxMs = 15 * 60 * 1000) {
    if (typeof value !== "string")
        return null;
    const text = value.trim();
    if (!text)
        return null;
    if (/^\d+$/.test(text)) {
        return Math.min(maxMs, Number(text) * 1000);
    }
    const at = Date.parse(text);
    if (Number.isFinite(at))
        return Math.min(maxMs, Math.max(0, at - now));
    return null;
}
function isAllowedGatewayUrl(raw) {
    try {
        const url = new URL(String(raw));
        if (url.username || url.password)
            return false;
        if (url.protocol === "https:")
            return true;
        if (url.protocol === "http:") {
            const host = url.hostname.toLowerCase();
            return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
        }
        return false;
    }
    catch {
        return false;
    }
}
// Mirrors Nexus CLI's NEXUS_GATEWAY_URL override and HTTPS guard.
// Returns "" when an override is present but insecure or invalid.
function nexusGatewayBase(env) {
    const override = env && typeof env.NEXUS_GATEWAY_URL === "string" ? env.NEXUS_GATEWAY_URL.trim() : "";
    const candidate = override || exports.NEXUS_DEFAULT_BASE_URL;
    if (!isAllowedGatewayUrl(candidate))
        return "";
    return candidate.replace(/\/+$/, "");
}
// Exact Nexus/FireConnect attribution used to tell a Nexus-written legacy
// provider from a hand-written Fireworks provider.
function isNexusAttributionHeader(headers) {
    if (!isPlainObject(headers))
        return false;
    for (const name of Object.keys(headers)) {
        const value = headers[name];
        if (typeof value !== "string")
            continue;
        if (name.toLowerCase() === "http-referer" && ATTRIBUTION_REFERER.test(value.trim()))
            return true;
        if (name.toLowerCase() === "user-agent" && /^(?:fireconnect|nexus)\/(?:unknown|\d+\.\d+\.\d+)$/i.test(value.trim()))
            return true;
    }
    return false;
}
// Whether a provider entry's configured base URL sends requests to Fireworks.
function sendsToFireworks(baseURL) {
    if (baseURL === undefined || baseURL === null || baseURL === "")
        return true;
    try {
        const url = new URL(String(baseURL));
        const host = url.hostname.toLowerCase();
        return url.protocol === "https:" && (host === FIREWORKS_GATEWAY_HOST || host.endsWith("." + FIREWORKS_GATEWAY_HOST));
    }
    catch {
        return false;
    }
}
function remapRetiredFireworksProviderId(config, id) {
    if (id === "fireworks" &&
        !(config.provider && config.provider.fireworks) &&
        !(config.providers && config.providers.fireworks) &&
        ((config.provider && config.provider["fireworks-ai"]) || (config.providers && config.providers["fireworks-ai"]))) {
        return "fireworks-ai";
    }
    return id;
}
function ownsNexusFireworksProvider(config, id) {
    if (!isPlainObject(config) || !FIREWORKS_PROVIDER_IDS.includes(id))
        return false;
    const native = config.providers && config.providers[id];
    const legacy = config.provider && config.provider[id];
    if (id === "nexus-fireworks")
        return Boolean(native || legacy);
    const headers = native ? native.headers : legacy && legacy.options && legacy.options.headers;
    return isNexusAttributionHeader(headers);
}
function nexusProviderSettings(config, id) {
    if (!isPlainObject(config) || !id)
        return undefined;
    const native = config.providers && config.providers[id];
    if (isPlainObject(native))
        return native.settings;
    const legacy = config.provider && config.provider[id];
    if (!isPlainObject(legacy))
        return undefined;
    const options = isPlainObject(legacy.options) ? legacy.options : undefined;
    const optionBase = options && typeof options.baseURL === "string" ? options.baseURL : "";
    const baseURL = optionBase.trim()
        ? optionBase
        : typeof legacy.api === "string" && legacy.api.trim()
            ? legacy.api
            : undefined;
    return baseURL !== undefined ? { ...(options || {}), baseURL } : options;
}
function nexusProviderEndpoints(config, id) {
    if (!config || !id)
        return [];
    const native = config.providers && config.providers[id];
    if (isPlainObject(native)) {
        const url = native.settings && native.settings.baseURL;
        return typeof url === "string" && url.trim() ? [url.trim()] : [];
    }
    const legacy = config.provider && config.provider[id];
    if (!isPlainObject(legacy))
        return [];
    return [legacy.api, legacy.options && legacy.options.baseURL]
        .filter((url) => typeof url === "string" && url.trim())
        .map((url) => url.trim());
}
function nexusProviderSendsToFireworks(config, id) {
    const endpoints = nexusProviderEndpoints(config, id);
    return endpoints.every((url) => sendsToFireworks(url));
}
// Finds the Fireworks key configured for OpenCode, following Nexus's own
// OpenCode plugin rules: model prefix first, then nexus-fireworks, then legacy
// IDs with Nexus attribution; v2 providers[id] over v1 provider[id]; literal
// fw_ keys (or {env:NAME} references) only when baseURL targets Fireworks.
function findNexusKeySpec(config) {
    if (!isPlainObject(config))
        return null;
    const model = typeof config.model === "string" ? config.model : "";
    const selectedRaw = FIREWORKS_PROVIDER_IDS.find((id) => model.startsWith(id + "/"));
    const selected = remapRetiredFireworksProviderId(config, selectedRaw);
    const order = [];
    for (const id of [selected, "nexus-fireworks", ...FIREWORKS_PROVIDER_IDS]) {
        if (id && !order.includes(id))
            order.push(id);
    }
    for (const id of order) {
        if (!ownsNexusFireworksProvider(config, id))
            continue;
        if (!nexusProviderSendsToFireworks(config, id))
            continue;
        const settings = nexusProviderSettings(config, id);
        const rawKey = settings && settings.apiKey;
        if (typeof rawKey !== "string" || !rawKey.trim())
            continue;
        const trimmed = rawKey.trim();
        if (trimmed.startsWith("fw_"))
            return { kind: "literal", key: trimmed, providerId: id };
        const envMatch = ENV_REF_RE.exec(trimmed);
        if (envMatch)
            return { kind: "env", envName: envMatch[1], providerId: id };
    }
    return null;
}
// Strips // and /* */ comments outside string literals so opencode.jsonc parses
// with JSON.parse without corrupting URLs like "https://api.fireworks.ai".
function stripJsonComments(text) {
    const src = String(text || "");
    let out = "";
    let inString = false;
    let quote = "";
    let escape = false;
    let lineComment = false;
    let blockComment = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        const next = src[i + 1];
        if (lineComment) {
            if (ch === "\n") {
                lineComment = false;
                out += ch;
            }
            continue;
        }
        if (blockComment) {
            if (ch === "*" && next === "/") {
                blockComment = false;
                i++;
            }
            else if (ch === "\n") {
                out += "\n";
            }
            continue;
        }
        if (inString) {
            out += ch;
            if (escape) {
                escape = false;
            }
            else if (ch === "\\") {
                escape = true;
            }
            else if (ch === quote) {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === "/" && next === "/") {
            lineComment = true;
            i++;
            continue;
        }
        if (ch === "/" && next === "*") {
            blockComment = true;
            i++;
            continue;
        }
        out += ch;
    }
    // Remove trailing commas outside strings (JSONC allows them).
    let cleaned = "";
    inString = false;
    escape = false;
    for (let i = 0; i < out.length; i++) {
        const ch = out[i];
        if (inString) {
            cleaned += ch;
            if (escape)
                escape = false;
            else if (ch === "\\")
                escape = true;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            cleaned += ch;
            continue;
        }
        if (ch === ",") {
            let j = i + 1;
            while (j < out.length && /\s/.test(out[j]))
                j++;
            if (out[j] === "}" || out[j] === "]")
                continue;
        }
        cleaned += ch;
    }
    return cleaned;
}
function mergeProviderMap(base, incoming) {
    const out = { ...(isPlainObject(base) ? base : {}) };
    if (!isPlainObject(incoming))
        return out;
    for (const id of Object.keys(incoming)) {
        const entry = incoming[id];
        const prev = out[id];
        if (isPlainObject(prev) && isPlainObject(entry)) {
            const merged = { ...prev, ...entry };
            if (isPlainObject(prev.options) || isPlainObject(entry.options)) {
                merged.options = { ...(prev.options || {}), ...(entry.options || {}) };
            }
            if (isPlainObject(prev.settings) || isPlainObject(entry.settings)) {
                merged.settings = { ...(prev.settings || {}), ...(entry.settings || {}) };
            }
            if (isPlainObject(prev.headers) || isPlainObject(entry.headers)) {
                merged.headers = { ...(prev.headers || {}), ...(entry.headers || {}) };
            }
            out[id] = merged;
        }
        else {
            out[id] = entry;
        }
    }
    return out;
}
// Merges parsed OpenCode config documents in ascending precedence order
// (the order reported by "opencode debug config").
function mergeOpencodeConfigs(docs) {
    let acc = { provider: {}, providers: {} };
    if (!Array.isArray(docs))
        return acc;
    for (const doc of docs) {
        if (!isPlainObject(doc))
            continue;
        const next = {};
        if (typeof doc.model === "string" && doc.model.trim())
            next.model = doc.model;
        next.provider = mergeProviderMap(acc.provider, doc.provider);
        next.providers = mergeProviderMap(acc.providers, doc.providers);
        acc = { ...acc, ...next };
    }
    return acc;
}
function parseUserResourceName(value) {
    if (typeof value !== "string")
        return null;
    const match = USER_RESOURCE_RE.exec(value.trim());
    if (!match)
        return null;
    return { accountId: match[1], userId: match[2], userName: "accounts/" + match[1] + "/users/" + match[2] };
}
function isValidIdSegment(value) {
    return typeof value === "string" && ID_SEGMENT_RE.test(value);
}
// Nexus CLI treats 4xx (except 408 and 429) as a definite refusal.
function isNexusDefiniteRefusal(status) {
    return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}
// Raw usedPercent >= 100 means the plan cap is actually reached (99.6% is not capped).
function isNexusLimitReached(usedPercent) {
    return typeof usedPercent === "number" && Number.isFinite(usedPercent) && usedPercent >= 100;
}
function parseWindowUsage(raw) {
    if (!isPlainObject(raw))
        return null;
    const usedPercent = raw.usedPercent;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0)
        return null;
    let resetsAt = null;
    if (typeof raw.endTime === "string" && raw.endTime.trim()) {
        const t = Date.parse(raw.endTime);
        if (Number.isFinite(t) && t > 0)
            resetsAt = t;
    }
    return { usedPercent, resetsAt };
}
function parseNexusPlanUsage(raw) {
    if (!isPlainObject(raw))
        return { kind: "invalid" };
    const monthly = parseWindowUsage(raw.monthly);
    const window = parseWindowUsage(raw.rollingWindow);
    if (!monthly && !window)
        return { kind: "unavailable" };
    const overageStatus = typeof raw.overageStatus === "string" && KNOWN_OVERAGE_STATUSES.has(raw.overageStatus)
        ? raw.overageStatus
        : null;
    return { kind: "ready", usage: { monthly, window, overageStatus } };
}
function parseNexusAccount(raw) {
    if (!isPlainObject(raw))
        return null;
    const suspendState = typeof raw.suspendState === "string" && raw.suspendState.trim() !== ""
        ? raw.suspendState.trim()
        : null;
    let ownsWallet = null;
    if (typeof raw.organization === "string") {
        ownsWallet = raw.organization.trim() === "";
    }
    else if (raw.organization === undefined) {
        ownsWallet = true;
    }
    return { suspendState, ownsWallet };
}
function parseNexusPlans(raw) {
    const plans = isPlainObject(raw) && Array.isArray(raw.nexusPlans) ? raw.nexusPlans : [];
    if (!plans.length)
        return null;
    const plan = plans.find((p) => p && IN_FORCE_STATES.has(p.state)) ||
        plans.find((p) => p && p.state !== "ENDED") ||
        plans[0];
    if (!plan || typeof plan !== "object")
        return null;
    const tier = typeof plan.tier === "string" ? plan.tier.trim() : "";
    const state = typeof plan.state === "string" ? plan.state.trim() : "";
    return { tier, state };
}
function titleCaseCode(value) {
    const clean = String(value || "").trim();
    if (!clean)
        return "";
    return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}
function nexusPlanLabel(planInfo) {
    if (!planInfo || !planInfo.tier)
        return "Nexus";
    const base = TIER_LABELS[planInfo.tier] || titleCaseCode(planInfo.tier);
    const state = planInfo.state || "";
    if (!state || state === "ACTIVE")
        return base;
    if (state === "CANCELING")
        return base + " · Canceling";
    return base + " · " + titleCaseCode(state);
}
function resolveNexusStanding(input) {
    const options = isPlainObject(input) ? input : {};
    const overageStatus = options.overageStatus || null;
    const suspendState = options.suspendState || null;
    const ownsWallet = options.ownsWallet === undefined ? null : options.ownsWallet;
    if (overageStatus === "OVERAGE_STATUS_ACTIVE") {
        if (ownsWallet === false)
            return "unavailable";
        if (ownsWallet === null || suspendState === null)
            return "unconfirmed";
        if (suspendState === "CREDIT_DEPLETED")
            return "depleted";
        if (suspendState !== "UNSUSPENDED")
            return "unavailable";
        return "available";
    }
    if (overageStatus === "OVERAGE_STATUS_DISABLED")
        return "unavailable";
    return "unconfirmed";
}
function resolveNexusCreditNotice(usage, account) {
    if (!usage)
        return null;
    let limitLabel = "";
    if (usage.monthly && isNexusLimitReached(usage.monthly.usedPercent)) {
        limitLabel = "Monthly limit";
    }
    else if (usage.window && isNexusLimitReached(usage.window.usedPercent)) {
        limitLabel = "5-hour limit";
    }
    else {
        return null;
    }
    const standing = resolveNexusStanding({
        overageStatus: usage.overageStatus,
        suspendState: account ? account.suspendState : null,
        ownsWallet: account ? account.ownsWallet : null,
    });
    if (standing === "available") {
        return { text: limitLabel + " reached · using wallet credits", tone: "status-warning", billingUrl: "" };
    }
    if (standing === "depleted") {
        return { text: limitLabel + " reached · credits used up", tone: "status-danger", billingUrl: exports.NEXUS_BILLING_URL };
    }
    return null;
}
function windowSummaryItem(item) {
    if (!item)
        return null;
    const limited = isNexusLimitReached(item.usedPercent);
    const left = Math.round(clampPercent(100 - item.usedPercent));
    return { left, resetsAt: item.resetsAt, limited, usedPercent: item.usedPercent };
}
function buildNexusUsage(planUsage, account, planInfo) {
    return {
        plan: nexusPlanLabel(planInfo),
        planState: planInfo ? planInfo.state : "",
        monthly: windowSummaryItem(planUsage.monthly),
        window: windowSummaryItem(planUsage.window),
        overageStatus: planUsage.overageStatus || null,
        creditNotice: resolveNexusCreditNotice(planUsage, account || null),
    };
}
// Shared interpretation of already-fetched response bodies so desktop and TUI agree.
function interpretNexusBodies(usageBody, accountBody, planBody) {
    const parsed = parseNexusPlanUsage(usageBody);
    if (parsed.kind !== "ready")
        return { kind: parsed.kind };
    const account = accountBody != null ? parseNexusAccount(accountBody) : null;
    const planInfo = planBody != null ? parseNexusPlans(planBody) : null;
    return { kind: "ready", usage: buildNexusUsage(parsed.usage, account, planInfo) };
}
function nexusSummaryRow(key, label, short, item, now) {
    const left = item.left;
    const limited = !!item.limited;
    const tone = toneForNexus(left, limited);
    const resetsAt = item.resetsAt;
    const reset = resetsAt == null ? "reset time unavailable" : resetIn(resetsAt, now);
    const shortResetText = resetsAt == null ? "no reset time" : shortReset(resetsAt, now);
    const usedPct = 100 - left;
    const help = `${label}: ${left}% left · ${limited ? "limit reached · " : ""}${reset}`;
    return { key, label, short, left, usedPct, tone, limited, reset, shortReset: shortResetText, help, amount: "", resetAt: resetsAt };
}
function nexusSummary(usage, now = Date.now()) {
    const rows = [];
    if (usage.window) {
        rows.push(nexusSummaryRow("window", "5-hour", "5h", usage.window, now));
    }
    if (usage.monthly) {
        rows.push(nexusSummaryRow("monthly", "Monthly", "Mo", usage.monthly, now));
    }
    if (!rows.length)
        return { plan: usage.plan || "Nexus", rows: [], binding: null, creditNotice: usage.creditNotice || null };
    const binding = rows.reduce((best, item) => {
        if (item.limited && !best.limited)
            return item;
        if (best.limited && !item.limited)
            return best;
        return (item.left ?? Infinity) < (best.left ?? Infinity) ? item : best;
    }, rows[0]);
    return { plan: usage.plan || "Nexus", rows, binding, creditNotice: usage.creditNotice || null };
}
