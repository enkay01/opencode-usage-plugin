# OpenCode Go usage meter

A small OpenCode plugin showing the remaining 5-hour, weekly and monthly Go allowance. It has a TUI part and an OpenCode desktop (Rune) GUI part.

- **Desktop (Rune):** three themed progress rings in the sidebar (on Home and in sessions), plus a **Go usage** breakdown panel with per-window used/remaining bars and reset times. Rings and bars are green above 50% left, amber from 21% to 50%, and red at 20% or less (or while rate-limited). The sidebar card opens the breakdown panel, and there is one meter per screen. The model picker header also receives the Go usage meter through the host API.
- **TUI:** the home footer shows a compact view; the session sidebar shows reset times and status.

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

Preserve any other entries already in that file. `package.json` exports `./gui-experimental` pointing at `gui/plugin.toml`. OpenCode watches config and reloads it live, or run `opencode reload`. Approve the plugin once in **Settings > Extensions > Plugins** (or the prompt on first load). The plugin requests no privileged capabilities: it only draws UI and sends a read-only `GET /api/experimental/usage/limits` request through the app's server connection.

The desktop part reads the same usage service the bundled Go allowance dialog uses, so it needs no API key in plugin configuration. It retains the last reading and marks it **Stale** if a refresh fails. The breakdown panel uses the three windows the server reports; per-model Go allowance percentages are not provided by the service, so none are invented. Per-model dollar and token spend remains in the Console Activity page.

## TUI installation

Requires OpenCode 2.2.7 or newer with the v2 TUI plugin API, Bun, and a terminal with Unicode support. Clone this repository and run `bun install` in the cloned directory. Add the absolute path of your clone to the `plugins` array in `~/.config/opencode/cli.json` (on Windows, use forward slashes):

```json
{
  "plugins": ["/path/to/your/opencode-usage-plugin"]
}
```

Preserve any other entries already in that file. The session sidebar must be visible to see its detailed meters.

Connect to **OpenCode Go** using `/connect`. The TUI plugin reads the active saved Go key using the local `opencode auth export opencode-go` command and holds it only in memory. Alternatively, supply `OPENCODE_GO_USAGE_KEY` through your preferred secret manager before launching OpenCode; this takes precedence. The plugin sends the key only to `https://opencode.ai/zen/go/v1/usage` over HTTPS. If no Go key is available, the TUI plugin uses the OpenCode server's experimental usage-limits API for a connected Console workspace without reading its credential. Do not put a key in plugin configuration or commit it. Restart OpenCode after changing the saved Go key.

## How it works

The percentages come from OpenCode's usage service, not from a token or price estimate. Go uses a shared allowance across models, with model- and plan-dependent consumption rates. Both parts poll every 30 seconds; the desktop part also coalesces refreshes after agent turns with a minimum interval between event-triggered requests, and the TUI part does the same. Requests do not run inference. Timers, event listeners and the direct-key request are cleaned up on unload.

OpenCode's usage-limits API does **not** provide Go allowance usage by model. The plugin does not treat the Console's per-model dollar spend as a percentage of the shared allowance. This means per-model percentages cannot currently be reported accurately by this plugin. The Console Activity page remains available for per-model dollar and token totals; those are not Go allowance percentages. The service is experimental and can change.

## Development

`bun test` and `bun run typecheck`. The TUI part uses the host's Solid and OpenTUI versions; the desktop part uses the host's `@opencode/plugin` and `@opencode/ui` modules and has no build step. The GUI tests validate rendered node props against the installed app's `opencode.d.ts` when it is present.

References: [OpenCode TUI plugins](https://opencode.ai/docs/build/plugins/cli/), [OpenCode GUI plugins](https://opencode.ai/docs/build/plugins/gui/), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), and [issue #52026](https://github.com/anomalyco/opencode/issues/52026).
