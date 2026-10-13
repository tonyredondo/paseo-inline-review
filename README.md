# paseo-inline-review

A [Paseo](https://paseo.sh) plugin for commenting on agent responses inline and sending the comments back as a review.

## What it does

- Replaces each assistant response with Markdown that supports inline review. Use Cmd/Ctrl + click on desktop or double-tap on mobile to comment on text, headings, quotes, callouts, footnotes and individual table cells. Cells also offer a long-press comment action in the native app. Images and details sections have dedicated comment buttons. Text uses the plugin's own CommonMark-style parser with GFM tables because Paseo does not expose its native markdown renderer to plugins.
- **Comment on response** appears once on each final response card and adds general feedback for the whole response. General comments appear before targeted comments in the panel and in the review sent to the agent.
- Native user-message cards include a visible Copy icon that copies the original message, including its Markdown formatting. Touch browsers keep Paseo's original message actions visible without hover.
- For Codex, user-message images omitted by Paseo's plugin timeline are recovered from the agent's session on the daemon. They appear as thumbnails inside our mobile cards and missing desktop attachment rails, and open the shared zoom viewer. Recovery requires a unique message match and a readable Codex session; older attachments outside the bounded recent index may be unavailable. It does not require changes to Paseo or the native app.
- The enlarged image carousel, image links and file tabs share a viewer with pinch/pan and zoom controls. Oversized local images are compressed into detailed previews without changing the original; transfers remain capped at 3 MiB on mobile and 5 MiB on desktop. Loaded images use a shared LRU: up to 8 entries / 24 MiB on mobile and 16 entries / 64 MiB on desktop, counting retained Base64 strings conservatively. Returning to an image or reopening its viewer shares pending loads. After one minute, cached images stay visible while a file-version check avoids retransmitting unchanged files. Visible images remain retained until their viewer closes; the platform owns decoded-image memory.
- Adds a "Review (n)" composer pill for every agent that opens the plugin panel.
- On web, the enlarged carousel can download the selected original local image, with progress and bounded transfer chunks.
- Comments persist in the daemon store and carry a status: **pending** comments are included in the next "Send to agent"; **sent** comments stay visible as muted conversation context (and can be re-opened).
- The agent panel offers:
  - **Send to agent**: sends the pending comments (plus an optional note) directly to the agent through the SDK and marks them sent.
  - **Clear**: discards the agent's comments.

## Install

```bash
paseo plugin add github:tonyredondo/paseo-inline-review
```

Paseo runs the plugin's declared build steps during managed installs and
updates. They install the pinned npm dependencies and generate the minified
client entry automatically; a failed build leaves the previous installed
version active.

or from a local checkout:

```bash
npm install
paseo plugin install /path/to/paseo-inline-review
```

`npm install` also generates the client entry through the package `prepare`
hook. This keeps local installation compatible with Paseo versions that
predate managed plugin builds.

## Development

```bash
npm install
npm run dev                 # watch client/ and shared/ and rebuild on changes
npm run typecheck
npm test
npm run reload              # build, typecheck, then reload the plugin
paseo plugin logs inline-review
```

The authored client entry is `client/plugin-entry.tsx`.
`client/generated-entry.js` is an ignored, minified build artifact consumed by
the stable `index.client.tsx` entry; do not edit it. `npm run build:client`
updates it once, while `npm run dev` keeps it current during editing. The
typecheck, test, performance, and reload commands rebuild it automatically.

Performance checks:

```bash
npm run benchmark:startup   # direct bundle versus the two-pass minified entry
npm run perf                # rendering, stores, scanner cache, and transfer models
npm run size:client         # minified transfer proxy and client import boundary
npm run size:installed      # authoritative bundle served by the running daemon
```

The syntax highlighter keeps language data packed until first use and caches
one immutable scanner template per canonical language. Host-card DOM styles
use a five-second cross-bundle lease: a healthy reload takes ownership without
flashing native bubbles, while a plugin that does not return still has its
old card styles removed after the grace period.

Requires Paseo >= 0.11.1 in both the app and daemon, with plugins enabled on the daemon (`Settings → Plugins → Enable plugins`, or `pluginsEnabled: true` in the daemon config). The plugin is built against SDK 0.11.2; its APIs are also available in 0.11.1.

Paseo controls the reading width through **Settings → Appearance → Layout → Content width**. The plugin no longer widens timeline wrappers or changes native tool-row spacing. Existing experimental widening settings are ignored; reloading clears width overrides left by the old plugin without changing your saved Paseo appearance settings.
