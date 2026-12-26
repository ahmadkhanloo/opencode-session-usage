# OpenCode Session Usage

A read-only OpenCode Desktop plugin that shows cumulative session tokens, cost, cache mix, turns, model breakdown, all-session usage, seven-day activity, and optional budget alerts.

## Install

Copy plugin/ to ~/.config/opencode/plugins/session-usage/. Enable session-usage in OpenCode Desktop Extensions. The plugin requests UI and read-only access only.

## Header total

The session-header indicator uses the cumulative token fields returned by the OpenCode session API: input, output, reasoning, cache read, and cache write. It updates after session and message events.

## Data quality

The panel marks stale or partial history, follows API cursors, and never replaces a successful snapshot with an incomplete response. Cost coverage distinguishes priced, free, unknown, and missing-cost calls.

## Development

plugin/init.js is the Desktop entry point. The plugin uses the OpenCode server API and does not write workspace files.
