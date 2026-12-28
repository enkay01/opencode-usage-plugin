# OpenCode Go usage meter

A small OpenCode plugin showing the remaining 5-hour, weekly and monthly Go allowance. It has a TUI part and an OpenCode desktop (Rune) GUI part.

- **Desktop (Rune):** three themed progress rings in the session header, plus a **Go usage** breakdown panel with per-window used/remaining bars and reset times. Rings and bars are green above 50% left, amber from 21% to 50%, and red at 20% or less (or while rate-limited). The header meter opens the breakdown panel, and there is one meter per screen. The panel's **Other providers** section shows Vercel Token Pass windows, with a 5-hour and monthly row on Token Pass and a monthly row on Token Pass Plus. The model picker header also receives the Go usage meter through the host API.
- **TUI:** the home footer shows a compact view; the session sidebar shows reset times, status and an Other providers block when a Vercel key is configured.

Each circle is a coarse visual indicator; the number is the authoritative percentage left.

## Desktop installation (OpenCode Rune app)

Requires OpenCode Desktop with GUI plugin contract 1.22 or newer (the bundled OpenCode 2.6.x app). Add this repository to the `plugins` array in `~/.config/opencode/opencode.jsonc` (on Windows, use forward slashes):

```json
{
  "plugins": [
    "file:///path/to/your/opencode-usage-plugin"
  ]
}
```

Preserve any other entries already in that file. `package.json` exports `./gui-experimental` pointing at `gui/plugin.toml`. OpenCode watches config and reloads it live, or run `opencode reload`. Approve the plugin once in **Settings > Extensions > Plugins** (or the prompt on first load). The plugin requests two capabilities: `network` for the documented Vercel AI Gateway credits request, and `process` for reading an installed Vercel credential through `opencode auth export vercel`.

The desktop part reads Go usage from the same server usage service the bundled Go allowance dialog uses, so Go needs no API key in plugin configuration. Vercel Token Pass usage is read directly from `GET https://ai-gateway.vercel.sh/v1/credits` with a standard AI Gateway bearer key. The key is taken from plugin option `vercelApiKey`, `OPENCODE_VERCEL_USAGE_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, or `opencode auth export vercel`, in that order, and is sent only to the Vercel AI Gateway host. Token Pass-scoped keys can return HTTP 403 for the credits endpoint; use a standard AI Gateway key. The section is hidden when no Vercel credential exists, and both providers retain the last reading and mark it **Stale** if a refresh fails. The breakdown panel uses the three Go windows the server reports; per-model Go allowance percentages are not provided by the service, so none are invented. Per-model dollar and token spend remains in the Console Activity page.

## TUI installation

Requires OpenCode 2.2.7 or newer with the v2 TUI plugin API, Bun, and a terminal with Unicode support. Clone this repository and run `bun install` in the cloned directory. Add the absolute path of your clone to the `plugins` array in `~/.config/opencode/cli.json` (on Windows, use forward slashes):

```json
{
  "plugins": ["/path/to/your/opencode-usage-plugin"]
}
```

Preserve any other entries already in that file. The session sidebar must be visible to see its detailed meters.

Connect to **OpenCode Go** using `/connect`. The TUI plugin reads the active saved Go key using the local `opencode auth export opencode-go` command and holds it only in memory. Alternatively, supply `OPENCODE_GO_USAGE_KEY` through your preferred secret manager before launching OpenCode; this takes precedence. The plugin sends the key only to `https://opencode.ai/zen/go/v1/usage` over HTTPS. If no Go key is available, the TUI plugin uses the OpenCode server's experimental usage-limits API for a connected Console workspace without reading its credential. Do not put a key in plugin configuration or commit it. Restart OpenCode after changing the saved Go key.

For Vercel Token Pass usage, the TUI checks `OPENCODE_VERCEL_USAGE_KEY`, `AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, then `opencode auth export vercel`, and sends the key only to `https://ai-gateway.vercel.sh/v1/credits` over HTTPS. The Other providers block stays hidden when no Vercel key is available. Token Pass-scoped keys can return HTTP 403 for this endpoint; use a standard AI Gateway key.

## How it works

The Go percentages come from OpenCode's usage service, not from a token or price estimate. Go uses a shared allowance across models, with model- and plan-dependent consumption rates. Vercel Token Pass percentages come from the documented AI Gateway credits endpoint: monthly remaining is `remaining / granted`, and the 5-hour window is capped by the remaining monthly dollar credit. Vercel polls on its own 30-second timer and after agent turns, with its own in-flight guard, stale reading and error state. Both parts poll every 30 seconds; the desktop part also coalesces refreshes after agent turns with a minimum interval between event-triggered requests, and the TUI part does the same. Requests do not run inference. Timers, event listeners and the direct-key request are cleaned up on unload. The Vercel integration uses the documented API only and does not scrape the Vercel dashboard.

OpenCode's usage-limits API does **not** provide Go allowance usage by model. The plugin does not treat the Console's per-model dollar spend as a percentage of the shared allowance. This means per-model percentages cannot currently be reported accurately by this plugin. The Console Activity page remains available for per-model dollar and token totals; those are not Go allowance percentages. The service is experimental and can change.

## Development

`bun test` and `bun run typecheck`. The TUI part uses the host's Solid and OpenTUI versions; the desktop part uses the host's `@opencode/plugin` and `@opencode/ui` modules and has no build step. The GUI tests validate rendered node props against the installed app's `opencode.d.ts` when it is present.

References: [OpenCode TUI plugins](https://opencode.ai/docs/build/plugins/cli/), [OpenCode GUI plugins](https://opencode.ai/docs/build/plugins/gui/), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), [Vercel AI Gateway REST API](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api), [Vercel API Terms](https://vercel.com/legal/api-terms), and [issue #52026](https://github.com/anomalyco/opencode/issues/52026).
