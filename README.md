# OpenCode Go usage meter

A small OpenCode v2 TUI plugin showing the remaining 5-hour, weekly and monthly Go allowance. The home footer shows a compact view; the session sidebar shows reset times and status. Each circle is a coarse visual indicator; the number is the authoritative percentage left.

## Requirements and installation

Requires OpenCode 2.2.7 or newer with the v2 TUI plugin API, Bun, and a terminal with Unicode support. Clone this repository and run `bun install` in the cloned directory. Add the absolute path of your clone to the `plugins` array in `~/.config/opencode/cli.json` (on Windows, use forward slashes):

```json
{
  "plugins": ["/path/to/your/opencode-usage-plugin"]
}
```

Preserve any other entries already in that file. Restart OpenCode. The session sidebar must be visible to see its detailed meters.

Connect to **OpenCode Go** using `/connect`. The plugin reads the active saved Go key using the local `opencode auth export opencode-go` command and holds it only in memory. Alternatively, supply `OPENCODE_GO_USAGE_KEY` through your preferred secret manager before launching OpenCode; this takes precedence. The plugin sends the key only to `https://opencode.ai/zen/go/v1/usage` over HTTPS. If no Go key is available, the plugin uses the OpenCode server's experimental usage-limits API for a connected Console workspace without reading its credential. Do not put a key in plugin configuration or commit it. Restart OpenCode after changing the saved Go key.

## How it works

The percentages come from OpenCode's usage service, not from a token or price estimate. Go uses a shared allowance across models, with model- and plan-dependent consumption rates. The plugin polls every 30 seconds and coalesces refreshes after agent executions, with a minimum interval for event-triggered requests. It retains the last reading and marks it stale if a refresh fails. Requests do not run inference. Timers, event listeners and the direct-key request are cleaned up on unload.

OpenCode's usage-limits API does **not** provide Go allowance usage by model. The sidebar says the breakdown is unavailable rather than treating the Console's per-model dollar spend as a percentage of the shared allowance. This means historical per-model percentages cannot currently be reported accurately by this plugin. The Console Activity page remains available for per-model dollar and token totals; those are not Go allowance percentages. The service is experimental and can change.

## Development

`bun test` and `bun run typecheck`. The plugin uses the host's Solid and OpenTUI versions. No inference is needed to fetch usage.

References: [OpenCode TUI plugins](https://opencode.ai/docs/build/plugins/cli/), [Go usage limits](https://opencode.ai/docs/console/go/#usage-limits), and [issue #52026](https://github.com/anomalyco/opencode/issues/52026).
