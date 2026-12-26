# OpenCode Session Usage

A read-only OpenCode Desktop plugin that shows cumulative session tokens, cost, cache mix, turns, model breakdown, recent usage trends, per-session tool, skill and command activity, and optional budget alerts.

## Install

Requires OpenCode Desktop V2 with GUI plugin contract 1.22 or later. Run:

```sh
opencode plugin add github:ahmadkhanloo/opencode-session-usage#v1.5.1
```

In **Settings → Extensions → Plugins**, review the plugin permissions and enable it when prompted. Click the token total in a chat header to open Session Usage.

## Header total

The session-header indicator uses the cumulative token fields returned by the OpenCode session API: input, output, reasoning, cache read, and cache write. It updates after session and message events.

## Data quality

The panel marks stale or partial history, follows API cursors, and never replaces a successful snapshot with an incomplete response. Cost coverage distinguishes priced, free, unknown, and missing-cost calls.

## Development

init.js is the Desktop entry point. The plugin uses the OpenCode server API and does not write workspace files.
