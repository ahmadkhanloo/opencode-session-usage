# OpenCode Session Usage

A read-only OpenCode Desktop plugin that shows cumulative session tokens, cost, cache mix, turns, model breakdown, recent usage trends, per-session tool call activity, and optional budget alerts.

## Install

Requires OpenCode Desktop V2 with GUI plugin contract 1.22 or later. Run:

```sh
opencode plugin add github:ahmadkhanloo/opencode-session-usage#v1.5.2
```

In **Settings → Extensions → Plugins**, review the plugin permissions and enable it when prompted. Click the token total in a chat header to open Session Usage.

## OpenCode plugin configuration

As an alternative to the CLI, add this entry to the `plugins` array in
`~/.config/opencode/opencode.json`. Keep your other entries and use only one
installation method for this plugin.

```json
{
  "plugins": ["github:ahmadkhanloo/opencode-session-usage#v1.5.2"]
}
```

Restart OpenCode Desktop, then review and enable the plugin in **Settings → Extensions → Plugins**.

## Native OpenCode Desktop integration

This is a GUI plugin for **OpenCode Desktop V2 only**. The [package export](./package.json)
`./gui-experimental` points to [plugin.toml](./plugin.toml), which declares
`session-usage` and GUI contract `1.22`. The [Desktop entry point](./init.js)
uses `plugin.defineWindow` from `@opencode/plugin` and registers its panel with `ctx.AddPanel`.

The window registers a token indicator in `session.header` with `ctx.AddSlot`. Click the token total in a conversation to open the **Token Usage** panel. Open the **Activity** tab to see individual tool calls for that conversation with their status, detail and timestamp.

## Header total

The session-header indicator uses the cumulative token fields returned by the OpenCode session API: input, output, reasoning, cache read, and cache write. It updates after session and message events.

## Data quality

The panel marks stale or partial history, follows API cursors, and never replaces a successful snapshot with an incomplete response. Cost coverage distinguishes priced, free, unknown, and missing-cost calls.

## Development

init.js is the Desktop entry point. The plugin uses the OpenCode server API and does not write workspace files.
