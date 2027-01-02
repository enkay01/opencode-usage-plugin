# OpenCode Go usage meter

A small OpenCode plugin showing the remaining 5-hour, weekly and monthly Go allowance, plus usage for other connected providers. It has a TUI part and an OpenCode desktop (Rune) GUI part.

- **Desktop (Rune):** three themed progress rings in the session header, plus a **Go usage** breakdown panel with per-window used/remaining bars and reset times. Rings and bars are green above 50% left, amber from 21% to 50%, and red at 20% or less (or while rate-limited). The header meter opens the breakdown panel, and there is one meter per screen. The panel's **Other providers** section shows **Vercel Token Pass** and **Nexus Fireworks** (Fireworks Nexus plan) cards side by side. Each card appears on its own when its provider credential is configured, so you can see one or both. The model picker header also receives the Go usage meter through the host API.
- **TUI:** the home footer shows a compact Go view plus compact Vercel and Nexus entries when those keys are configured. The session sidebar shows Go reset times and status, and an **Other providers** block with Vercel Token Pass and Nexus Fireworks when either provider has a credential.

Each circle is a coarse visual indicator; the number is the authoritative percentage left.

## What Nexus Fireworks shows

Nexus Fireworks is [Fireworks Nexus](https://docs.fireworks.ai/nexus), Fireworks' coding plan. A Nexus plan has two allowance windows: a **5-hour session** window and a **Monthly** window (Nexus has no weekly window). This plugin shows:

- The plan badge from `nexusPlans` (for example `Pro`, `Max`, `Ultra`, or `Pro · Canceling`).
- **5-hour** and **Monthly** rows with percent left, percent used, and the reset time from each window's `endTime`. Percent left is `round(100 - usedPercent)` and a window is marked **Limit reached** only when the raw `usedPercent` is 100 or higher (99.6% used is not capped yet). If the server reports no active `rollingWindow`, only the Monthly row is shown.
- When a plan window reaches its cap, a wallet-credit notice follows Nexus CLI's own rules: `5-hour limit reached · using wallet credits` (or `Monthly limit`) when own-wallet overage is active and the wallet is funded, or `credits used up` when `suspendState` is `CREDIT_DEPLETED`. Under a plan cap no wallet notice is shown.
- A footer note that included usage covers Fireworks open models and that percentages can lag your activity by several minutes, with an **Open Nexus Home** button that opens `https://nexus.fireworks.ai/home` in your browser.

## Desktop installation (OpenCode Rune app)

Requires OpenCode Desktop with GUI plugin contract 1.22 or newer (the bundled OpenCode 2.6.x app). Add this repository to the `plugins` array in `~/.config/opencode/opencode.jsonc` (on Windows, use forward slashes):

```json
{
  "plugins": [
    "file:///path/to/your/opencode-usage-plugin"
  ]
}
```

Preserve any other entries already in that file. `package.json` exports `./gui-experimental` pointing at `gui/plugin.toml`. OpenCode watches config and reloads it live, or run `opencode reload`. Approve the plugin once in **Settings > Extensions > Plugins** (or the prompt on first load). The plugin requests two capabilities: `network` for the documented Vercel AI Gateway credits request and the Fireworks account usage requests, and `process` for reading provider credentials and config files through local commands (`opencode auth export`, `opencode debug config`, `cat` / PowerShell `Get-Content`, and environment reads).

The desktop part reads Go usage from the same server usage service the bundled Go allowance dialog uses, so Go needs no API key in plugin configuration.

Vercel Token Pass usage is read directly from `GET https://ai-gateway.vercel.sh/v1/credits` with a standard AI Gateway bearer key. The key is taken from plugin option `vercelApiKey`, `OPENCODE_VERCEL_USAGE_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, or `opencode auth export vercel`, in that order, and is sent only to the Vercel AI Gateway host. Token Pass-scoped keys can return HTTP 403 for the credits endpoint; use a standard AI Gateway key.

Nexus Fireworks usage is read from `https://api.fireworks.ai` (see "Endpoints and polling" below). The bearer key is resolved in this order:

1. Plugin option `nexusFireworksApiKey` (if set in plugin options).
2. Environment variable `OPENCODE_NEXUS_FIREWORKS_USAGE_KEY`.
3. Your OpenCode config (`opencode.json` and `opencode.jsonc`, found through `opencode debug config` with a fallback to `~/.config/opencode/opencode.json` and `~/.config/opencode/opencode.jsonc`). It looks for `nexus-fireworks` first, then `fireworks-ai` or `fireworks` entries that carry Nexus CLI's `HTTP-Referer` attribution header. It prefers v2 `providers[id].settings.apiKey` over v1 `provider[id].options.apiKey` and also accepts `{env:VAR_NAME}` references. Following Nexus's own OpenCode plugin safety rule, a config key is used only when that provider's `baseURL` points to `https://api.fireworks.ai` or a regional `https://*.api.fireworks.ai` host, so a key written for a third-party proxy is never sent to Fireworks.
4. Environment variable `FIREWORKS_API_KEY`.
5. `opencode auth export` for `nexus-fireworks`, `fireworks-ai`, then `fireworks`.

This works with the configuration that `nexus opencode on` writes (`provider["nexus-fireworks"].options.apiKey` in `opencode.json`), even though that key is not stored by `opencode auth` and never appears in `opencode auth list`. Resolved keys and account/user IDs are cached in memory only and are re-read on the next allowed refresh after a 401.

The section is hidden when no provider credential exists. Vercel, Nexus, and Go poll independently; any provider keeps its last reading and marks it **Stale** if a refresh fails. The breakdown panel uses the three Go windows the server reports; per-model Go allowance percentages are not provided by the service, so none are invented. Per-model dollar and token spend for Go remains in the Console Activity page.

## TUI installation

Requires OpenCode 2.2.7 or newer with the v2 TUI plugin API, Bun, and a terminal with Unicode support. Clone this repository and run `bun install` in the cloned directory. Add the absolute path of your clone (or a `file://` URL to `src/tui.tsx`) to the `plugin` array in `~/.config/opencode/cli.json` (on Windows, use forward slashes). In OpenCode v2 the CLI plugin list key is singular `plugin`; a legacy `plugins` array or legacy `tui.json` file is migrated or ignored depending on version, so check `cli.json` if meters do not appear:

```json
{
  "plugin": ["/path/to/your/opencode-usage-plugin"]
}
```

Preserve any other entries already in that file (for example any other TUI plugins you have installed). The session sidebar must be visible to see its detailed meters, or press `ctrl+p` and run the command to toggle the sidebar. TUI plugins can also be disabled individually with `plugin_enabled` in `cli.json` (for example `{ "plugin_enabled": { "go-usage-meter": true } }`).

The TUI part resolves `./tui` from `package.json` (`src/tui.tsx`) and loads shared parsers as TypeScript ES modules (`src/vercel-core.ts` and `src/nexus-core.ts`), because OpenCode's TUI plugin loader links local modules as ESM under `"type": "module"`. Do not change `src/vercel-api.ts` or `src/nexus-api.ts` to import CJS `module.exports` `.js` files directly, as that fails at TUI load time.

Connect to **OpenCode Go** using `/connect`. The TUI plugin reads the active saved Go key using the local `opencode auth export opencode-go` command and holds it only in memory. Alternatively, supply `OPENCODE_GO_USAGE_KEY` through your preferred secret manager before launching OpenCode; this takes precedence. The plugin sends the key only to `https://opencode.ai/zen/go/v1/usage` over HTTPS. If no Go key is available, the TUI plugin uses the OpenCode server's experimental usage-limits API for a connected Console workspace without reading its credential. Do not put a Go key in plugin configuration or commit it. Restart OpenCode after changing the saved Go key.

For Vercel Token Pass usage, the TUI checks `OPENCODE_VERCEL_USAGE_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, then `opencode auth export vercel`, and sends the key only to `https://ai-gateway.vercel.sh/v1/credits` over HTTPS. The Other providers block stays hidden when no Vercel or Nexus key is available. Token Pass-scoped keys can return HTTP 403 for this endpoint; use a standard AI Gateway key.

For Nexus Fireworks usage, the TUI checks plugin option `nexusFireworksApiKey`, `OPENCODE_NEXUS_FIREWORKS_USAGE_KEY`, your OpenCode config files, `FIREWORKS_API_KEY`, then `opencode auth export` (`nexus-fireworks`, `fireworks-ai`, `fireworks`), in that order. It sends the bearer key only to `https://api.fireworks.ai` over HTTPS (or a loopback `http://127.0.0.1` / `localhost` URL if you set `NEXUS_GATEWAY_URL` for a local mock). Non-HTTPS remote `NEXUS_GATEWAY_URL` values are refused so a key is never sent in plaintext. TUI requests use `redirect: "error"` so the `Authorization` header is never forwarded by a redirect to another host.

## Endpoints and polling

For each Nexus refresh, the plugin reads:

- `GET /verifyApiKey` (response headers `x-fireworks-account-id` and `x-fireworks-developer-email`) and `GET /v1/accounts/{accountId}/users?filter=email%3D%22...%22&pageSize=2` to resolve `accounts/{account}/users/{user}`. This runs once per API key and is cached in memory.
- In parallel: `GET /v1/accounts/{accountId}/users/{userId}/nexusPlanUsage` (the two plan windows and `overageStatus`), `GET /v1/accounts/{accountId}/nexusPlans` (plan tier and state), and `GET /v1/accounts/{accountId}` (`suspendState` and wallet ownership). If `nexusPlans` or the account lookup fails, the plan windows still render with plan badge `Nexus` and no wallet standing.

These are the same read-only endpoints that Fireworks' official open-source [Nexus CLI](https://github.com/fw-ai-external/nexus-cli) calls to compute its credit standing (`packages/setup-cli/lib/fireworks/credit-standing.mjs` and `account-plan.mjs`), with the same `Authorization: Bearer` API key.

Polling and backoff rules for Nexus:

- Auto-refresh timer every 60 seconds, with a 60-second minimum interval between automatic requests (matching Nexus CLI's `CREDIT_STANDING_TTL_MS = 60_000`). Event-driven refreshes after agent turns respect the same 60-second floor. Explicit manual refreshes use a 10-second minimum interval.
- When no Nexus plan is reported (4xx other than 408/429 on `nexusPlanUsage`, or no user identity), automatic checks back off to once every 5 minutes (matching Nexus CLI's `CREDIT_STANDING_NO_PLAN_TTL_MS`).
- Per-request timeout is 5 seconds, response bodies are capped at 256 KB, and only one refresh runs at a time.
- HTTP 401 clears cached key and identity state, reports `Nexus key was rejected`, and pauses automatic requests for 5 minutes so an invalid or rotated key is not hammered.
- HTTP 429 honors the `Retry-After` header (capped at 15 minutes, with jitter) and pauses both automatic and manual requests until the cooldown ends. HTTP 408, 5xx, and network errors back off automatic retries with jitter. Errors and logs never include the key, email, account ID, user ID, or request URLs containing those IDs.

Requests never run inference. Timers, event listeners, and requests are cleaned up on unload.

## Terms of Service and privacy notes (Nexus / Fireworks)

This integration is unofficial and is not affiliated with or endorsed by Fireworks AI. It is single-user and local only: your API key and usage data never leave your machine except for the authenticated HTTPS requests to `api.fireworks.ai`. The plugin never scrapes `nexus.fireworks.ai` HTML, uses browser cookies or session tokens, runs headless browsers, or touches your OS keychain.

Terms references:

- [Fireworks Nexus Prosumer Terms of Service](https://fireworks.ai/terms-of-service-nexus) (last updated December 2, 2026) governs Nexus Pro and Nexus Teams plans (§1.6). It permits the Apache-2.0 licensed Nexus CLI client code (§7.2), prohibits overloading infrastructure and automated account creation (§5.2(8)), prohibits circumventing usage or rate limits (§5.2(4)), and requires keeping your API key secure and never sharing it (§3.1, §5.2(1)).
- [Fireworks Platform Terms of Service](https://fireworks.ai/terms-of-service) (last updated July 10, 2026) governs non-Nexus-plan Fireworks accounts and general platform use. §2.2(b) and §2.2(e) restrict human-exceeding automated volume and scraping; §1.2(d) and §2.2(d) restrict sharing or transferring API keys; §2.1 and §2.2(j) refer to documented or authorized means.

What we deliberately do to stay within these terms:

- Use the exact read-only JSON endpoints and credential flow that Fireworks' own official Nexus CLI uses, at the same or slower frequency than the CLI itself (60-second floor, 5-minute no-plan TTL, 5-second timeouts, `Retry-After` backoff). This is far below human browser request rates and never circumvents limits or overloads servers.
- Never call inference endpoints to sample headers or estimates, never call undocumented balance routes from `firectl` binaries (such as `/balance`), and never reverse engineer Nexus routing or model behavior.
- Keep credentials local and in memory only. Nothing is written to a cache file, printed to logs, or sent to any telemetry or third-party backend.

Residual risk to know about: `nexusPlanUsage` is the endpoint Nexus CLI itself uses, but it is not listed in the public Fireworks API reference. Calling an official client endpoint from a third-party plugin carries a small residual risk if Fireworks interprets §2.1/§2.2(j) (for plans governed by the general Terms) or an unlinked Usage Policy (referenced by Prosumer ToS §5.1) as limiting third-party clients. If you do not want the plugin to read Nexus plan usage, omit the `nexusFireworksApiKey` option and `OPENCODE_NEXUS_FIREWORKS_USAGE_KEY` variable and do not put an API key for `nexus-fireworks` in OpenCode config; the Nexus card stays hidden whenever no key is available. For authoritative usage and billing views, open [Nexus Home](https://nexus.fireworks.ai/home) or the [Nexus billing page](https://nexus.fireworks.ai/settings/billing). If strict documented-endpoint-only compliance matters for your account, check with Fireworks before using this Nexus integration.

## How Go and Vercel work

The Go percentages come from OpenCode's usage service, not from a token or price estimate. Go uses a shared allowance across models, with model- and plan-dependent consumption rates. Vercel Token Pass percentages come from the documented AI Gateway credits endpoint: monthly remaining is `remaining / granted`, and the 5-hour window is capped by the remaining monthly dollar credit. Vercel polls on its own 30-second timer and after agent turns, with its own in-flight guard, stale reading and error state. Both parts poll Go and Vercel every 30 seconds; the desktop part also coalesces refreshes after agent turns with a minimum interval between event-triggered requests, and the TUI part does the same. The Vercel integration uses the documented API only and does not scrape the Vercel dashboard.

OpenCode's usage-limits API does **not** provide Go allowance usage by model. The plugin does not treat the Console's per-model dollar spend as a percentage of the shared allowance. This means per-model percentages cannot currently be reported accurately by this plugin. The Console Activity page remains available for per-model dollar and token totals; those are not Go allowance percentages. The service is experimental and can change.

## Development

`bun test` and `bun run typecheck`. The TUI part uses the host's Solid and OpenTUI versions; the desktop part uses the host's `@opencode/plugin` and `@opencode/ui` modules and has no build step.

Pure parsers and summary helpers live once in `src/vercel-core.ts` and `src/nexus-core.ts` as TypeScript ES modules. The TUI imports them directly. For the desktop GUI (which loads CommonJS via `require`), run `bun run build:shared` (`scripts/build-shared.ts`) after editing either core file; it generates `gui/vercel-usage.js` and `gui/nexus-usage.js`. `test/shared-sync.test.ts` fails if those generated files are out of date with the sources. `gui/logic.js` exposes the Nexus helpers as `L.nexus` alongside the existing Vercel helpers, and `gui/init.js` plus `src/nexus-api.ts` / `src/vercel-api.ts` wrap the pure helpers with HTTP and credential lookup. The GUI tests validate rendered node props against the installed app's `opencode.d.ts` when it is present.

See [docs/evidence-capture.md](docs/evidence-capture.md) for how the live desktop and TUI checks were captured without moving the cursor or changing focus.

References: [OpenCode TUI plugins](https://opencode.ai/docs/build/plugins/cli/), [OpenCode GUI plugins](https://opencode.ai/docs/build/plugins/gui/), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), [Vercel AI Gateway REST API](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api), [Vercel API Terms](https://vercel.com/legal/api-terms), [Fireworks Nexus docs](https://docs.fireworks.ai/nexus), [Fireworks Nexus plans](https://docs.fireworks.ai/nexus/plans), [Nexus CLI source](https://github.com/fw-ai-external/nexus-cli), [Nexus Prosumer Terms](https://fireworks.ai/terms-of-service-nexus), [Fireworks Terms of Service](https://fireworks.ai/terms-of-service), and [issue #52026](https://github.com/anomalyco/opencode/issues/52026).