# Inline review implementation notes

## Migration to Paseo 0.22.3

The minimum is **0.22.3 on both runtimes**. The manifest uses one
`requirements.paseo` range. Adding a separate `requirements.app` would
split the checks. The build pins `@getpaseo/plugin@0.22.3` and its exact
`zod@4.6.7` peer. Keep the existing runtime ID to retain stored comments.

### API changes since 0.11.1

This inventory groups the public API changes by release family. It covers
the 46 published SDK declaration sets from 0.11.1 through 0.22.3, including
the previous 0.11.2 build target. Patch releases with no relevant declaration
changes are grouped with their parent. The [release history](https://github.com/getpaseo/paseo/blob/v0.22.3/CHANGELOG.md)
also covers changes to the host that do not alter the TypeScript API.
The [plugin reference](https://paseo.sh/docs/reference/plugins.md) tracks
Paseo’s latest release. For this branch the [pinned SDK](https://www.npmjs.com/package/@getpaseo/plugin/v/0.22.3)
and the 0.22.3 host determine availability.

| Releases | Changes for plugin authors | Decision for inline review |
| --- | --- | --- |
| 0.11.1–0.12 | Provider and ACP contracts evolved. Host fixes improved search, outline navigation, preview dismissal, reloads and the placement of late composer controls. | Keep host actions on ordinary desktop user rows. Remove selectors for obsolete host layouts. |
| 0.13 | The UI entry moved to `/client/ui`. Paseo added Markdown, streamed text, document frames, loading states, richer icons, translations, agent panels, tab state, file panels and file hooks. | Use the current entry, translations and Markdown on native user cards. Keep custom rendering where precise comment anchors or code line selection are needed. |
| 0.14–0.15 | Agent tools, MCP and lifecycle hooks expanded. Worktree creation became customizable. The app started caching smaller client bundles and preserving plugin state across disconnections. | Review stays a user action. Keep the smaller prebundle and explicitly reconcile state after reconnects. |
| 0.16 | Subscriptions, binary RPCs, entity references and queries, workspace badges, new workspace items, sidebar views, composer access and form controls arrived. The host changed how plugins read completed turns. | Subscribe once per installation, batch changed comment buckets, transfer original files as bytes, scope badges by host and workspace, and append reviews to drafts. Use whole turns only for terminal reconciliation. |
| 0.17 | Worktree managers, launch wrappers, session instructions, provider inspection and usage reporting expanded. The host preserved actions and timing on transformed replies. | Keep the agent’s prompt, provider, tools and workspace lifecycle unchanged. Preserve source identity and distinguish the plugin’s complete-response copy action from a fragment. |
| 0.18 | Plugins gained notifications, tunnels, richer provider events, workspace metadata and queued sends for active turns. | Send every review with `activeTurnBehavior: "queue"`. Review requires neither a tunnel nor a notification permission. |
| 0.19 | Host-specific approval, workspace layout commands, provider icons and lifecycle changes arrived. | Open tabs through `workspaceLayout.open`. Let the host handle placement and closure. Handle a rejected open without losing the clicked link. |
| 0.20 | Typed panel parameters and identity, pane retargeting, scoped actions, shortcuts, declarative composer pills, chat footers, embedded chat and HTML, navigation and bounded popovers arrived. | Use agent panels, tab revisions, scoped shortcuts, a Command Center action, a quick send pill and an optional footer. Keep one review surface per agent. |
| 0.21 | Host font scales, project icons, sidebar navigation, forward-compatible contributions and host-scoped lifetimes improved. The SDK changed its Zod peer. Notifications and plugin rows can interrupt a named stream without splitting the reply. | Use host typography, the exact peer version, and sequence-based streaming. Preserve repeated text and stop at tool or user boundaries. |
| 0.22–0.22.3 | Workspace archive warnings, sidebar footer icons and host fixes for collapsed turns, mobile bundles, approval and plugin loading arrived. | A pending count fits the workspace row. No global sidebar button or archive veto is needed. Archiving does not remove review data. |

### Ownership and failure handling

- **Timeline.** Register renderers and transformers first. The timeline
  transformer supplies source text and phase. A shared timeline observation
  waits for membership before reading history, reconciles rewinds and
  replacements, and backfills older rows on demand. A completed anonymous
  row gets a reproducible key. A fragment can replace its siblings only
  when it matches the full answer for that message ID. Split renderers
  defer permanent anchor moves until consolidation. Ambiguous targets
  remain visible for manual review.
- **Resume.** The daemon can send the first snapshot with the membership
  acknowledgement. It checks every cursor and counts sparse pages against
  the same 12-page search limit. It omits a passage only when the agent,
  epoch, sequence and projected content match a receipt from this
  installation. Older daemons still support a separate history read.
  Long replies use paragraph groups in the list. Each group keeps its
  draft and uses the full reply for references, comment anchors and copy.
  A reconnect keeps unsaved edits in the panel until the next successful
  read. Restore them only for the same epoch, prompt, reply and group.
  Rewinds and replacements discard them.
  The reader shares the chat’s comment store and leaves permanent anchor
  moves to the live chat.
- **Rendering.** Native user cards use `Markdown`. The assistant renderer
  needs paragraph, list item, block, image, cell and code line targets that
  a single read-only view cannot expose. It coalesces streaming updates
  without the deprecated `useRevealedText`. Links use `openExternalUrl`.
- **Host cards.** The [0.22.3 timeline projection](https://github.com/getpaseo/paseo/blob/v0.22.3/packages/app/src/plugins/timeline/projection.ts#L34-L42)
  can omit attachments. First use the host rail or the public history entry.
  Match a desktop card by its visible text and message ID. Only a missing
  Codex image can require a session lookup. The web adapter still owns
  styling and missing thumbnails. It never needs React internals. Preserve
  the five-second cleanup lease across bundle generations. In a shared
  window, only the active host owns the visible timeline. An inactive
  installation can take ownership again when the user switches back.
  Check the message identity again when opening a recovered attachment
  because the app can reuse a row between two observer callbacks.
- **Review state.** A subscription sends counts and invalidations. Only
  mounted conversations fetch comment data. When the stream closes, the
  app requests a count snapshot with the next revision check. A sidebar
  can request counts with an empty agent list. Failed reconnects keep
  that request valid. The next live snapshot stops polling and invalidates
  reads from the previous connection.
  A failed read can still retry while the stream is live. Save retries keep local
  edits dirty. The daemon serializes merges, atomically replaces the JSON
  file and only then acknowledges the save and publishes a change. If a
  remote edit or deletion arrives during editing, the draft can be saved
  under a new ID. Concurrent offline writes to the same ID resolve by
  revision, then timestamp and finally a stable content comparison.
  A clean client requests complete live lists for changed conversations
  with `omitDeleted`. This lets it drop missing comments without downloading
  all past deletions. Older clients still receive deletion IDs. Clients
  that request `columns` can receive multiple comments grouped by field.
  Exact quotes repeat by index within that batch, so several line comments
  share one copy of their code block. Check lengths and references before
  replacing any snapshot. Closing the last view releases sent comments once
  outstanding saves finish.
- **Retention.** Expire sent comments 30 days after `sentAtMs`. On the first
  read, persist a full grace period for older sent comments that lack this
  field. Reopening clears the date. An anchor move keeps it. The daemon
  checks the deadline on reads, on writes and with one timer while idle.
  Keep manual deletions permanent. For expired comments, retain the ID and
  revision so a later offline edit can still win. Store them per conversation
  in `expired/` and sync those writes before replacing `comments.json`.
  The replacement commits byte lengths. Readers ignore uncommitted tails
  after a failure and retries overwrite them. Keep these files together.
- **Sending.** The panel, reader, keyboard shortcut and quick action share a guard
  with insertion. All sends use the queue, even if the agent looked idle
  when the button appeared. A successful send marks only the versions it
  carried. The receipt preserves their revision and edit time so a newer
  edit from another device stays pending. Reopening advances the revision.
  Wait for a current read before sending, deleting or replacing comments.
  After focus resolves, request a fresh composer for the same agent and
  check the review and prompt again before inserting.
  Inserting the review leaves its comments pending. The host keeps the
  optional note in the tab. Device settings never change daemon behavior.
- **Files.** Prefer `paseo/file` for workspace text. The preview tab uses
  `(agentId, path)` as identity and its revision as a new location request.
  Binary transfers use a metadata call and sequential top-level `Uint8Array`
  responses. Each read checks the version, offset and byte count. Previews
  and thumbnails keep their separate image cache and size limits.

### Verification

Run the commands in [the README](README.md#development). Verify the managed
build from a clean copy without `client/generated-entry.js` or `node_modules`.
On a test host, check that each runtime rejects 0.22.2 and accepts 0.22.3.
Exercise streaming, a split reply, editing, remounting an anonymous row,
queued delivery, reconnection, two clients, a failed write and a changed file.
Inspect both wide and compact layouts, including the keyboard focus scopes.

#### Local verification on macOS arm64

The clean managed build with Node 24.24.0 and npm 11.21.3 produced the same
client and server byte for byte as the development build. Typechecking and 483 tests
passed. The 0.22.3 compatibility checker rejected 0.22.2 and accepted
0.22.3 separately for the app and daemon.

An isolated 0.22.3 daemon served the same bundle as the Paseo compiler.
Two clients verified subscription events, concurrent edits, deletion and a
3,145,737-byte download in two chunks, compared byte for byte. Chrome ran
the app’s 0.22.3 web build in English and Spanish with synthetic agents at
1480 × 960 and at 390 × 844 with touch input. Checks covered comment
targets, draft insertion, queued delivery, shortcuts, settings, file tabs,
galleries, missing Codex attachments and recovery after a failed read.

The follow-up used Chrome with the compiled plugin, a test host and the
0.22.3 composer adapter. Changing a draft during focus preserved the draft
and note. A retry inserted the review once. On desktop and touch layouts,
a comment on a split answer stayed on the second paragraph after the rows
merged and remounted, even when the first paragraph repeated a prior reply.

The fleet checks used separate temporary homes and daemons on one Mac.

- **Two daemons in one browser profile.** Switch back and forth with both
  chats mounted. Check badges, private tab notes, recovered images and
  different content at `~/guide.md`. Verify the keyboard and quick-send
  destinations in both agent histories. Stop one daemon and confirm the
  other still saves changes.
- **Two profiles on one daemon.** Edit the same comment, save a conflicting
  draft as new, and reconnect during a status change. A new comment arriving
  during bulk-delete confirmation cancels the operation and preserves the note.
- **Two clients on one daemon.** Delay a send receipt and edit the same
  comment from the other client. Test both arrival orders, concurrent
  writes, deletion, reopening and repeated receipts. Check the stored
  comments and pending counts on both clients after synchronization.
- **Three daemons over RPC.** Write 36 comments concurrently with matching
  IDs across hosts. Check each subscription and store, restart one daemon,
  and verify that it returns a fresh epoch and its original comments while
  both peers continue writing.

These checks do not cover a physical multi-computer network or the native
iOS and Android clients.

The following byte counts compare a clean build of `37875a2` with the
migration on the same machine, using each revision’s lockfile. Both
catalog bundles used the Paseo 0.22.3 compiler.

| What was measured | Base bytes | Base gzip | Migration bytes | Migration gzip |
| --- | ---: | ---: | ---: | ---: |
| Generated entry (`size:client`) | 169,885 | 54,783 | 189,897 | 62,312 |
| Compiled client (verified with `size:installed` on the test daemon) | 194,387 | 55,717 | 215,677 | 63,241 |

The compiled client grew by 7,524 gzip bytes (13.5%). Both versions exceed
the existing 50,386-byte warning threshold. The client import check found
no forbidden dependencies. The startup benchmark warms both graphs and
alternates build order over seven pairs. Prebundling reduced the second
pass output by 34% raw and 22% gzipped compared with a direct build of the
same sources. Median compile time was higher (12.4 ms versus 7.8 ms in this
run). This benchmark does not measure installed load latency.

## Earlier performance and compatibility work

The following log describes earlier releases. Its version requirements,
planned migrations and measurements are historical.

## Paseo 0.11.2 compatibility update (2026-10-13)

Verified locally on M5 against Paseo app/daemon 0.11.2 and release commit
`75953250959979b8f088bbca8dbd6ee61d0151b1`. Published in `eee0974`.

The public timeline transformer, renderer, host-hook and RPC contracts used by
this plugin remain compatible with the former 0.8.0 target. The SDK is now pinned
to 0.11.2. The manifest requires 0.11.1 or later in both the app and daemon;
the compatibility follow-up below explains that minimum.
Managed-install documentation uses the current `github:` source selector.

[Paseo's native Content width](https://github.com/getpaseo/paseo/pull/5680)
now owns timeline width. The plugin's 820 px wrapper detection, widening settings
and native tool-row margin overrides have been removed. This prevents assistant
cards and independent Claude reasoning rows from receiving different widths.
`HostCardController` retains our web user-card appearance and native actions;
the existing custom iPhone/iPad card remains by explicit user choice.

The controller removes only legacy plugin-owned width and spacing overrides.
Existing cross-bundle symbols and the five-second lease remain compatible with
the prior bundle. Cleanup now also leaves unowned native user-row styles intact.
Saved Paseo appearance preferences and retired plugin settings are not modified.

Verification on the final source tree:

- Two focused regressions failed before correction and pass afterward: mixed
  assistant/Claude reasoning width, and preservation of unowned native styles.
- TypeScript and all 377 tests pass; startup checks pass 3/3. Performance and
  import-boundary checks pass, with zero forbidden client imports.
- The client prebundle is 162,693 raw / 52,719 gzip bytes. After `npm run reload`,
  the running daemon serves 231,762 raw / 57,885 gzip bytes, SHA-256
  `1632c8dd4d957e3e5a0fc12c753e0c991c6e5bdaa9a571fdb788d9eb918a767f`.
  The gzip warning compares against the older September baseline; removing the
  widening code reduces the prebundle from this task's 168,315-byte starting point.
- The installed SDK successfully loads comments through the local plugin RPC and
  rejects invalid input. Desktop inspection finds no remaining widening markers.
- A browser fixture using the real plugin components and the 0.11.2 host row
  shape aligns user, assistant, reasoning and tool rows at native 820/1,200 px
  widths. At a 390 px viewport, all rows fit within 366 px without page overflow;
  light appearance and creating a table-cell comment also work.

The browser fixture substitutes host hooks and persistence. The subsequent
Codex attachment recovery below was also verified on the physical iPhone.
The SDK's user-message projection still omits attachment metadata; recovery
therefore uses the daemon's Codex session. No commit, push, remote deployment
or host SDK extension is part of this update.

### User-card icon follow-up (2026-10-13)

The custom mobile user card now shows only the Copy icon, followed by a Check
icon after clipboard success. The accessible label announces the copied state;
the existing 44 by 32 px touch target, error handling and feedback timer remain.
All 377 tests, TypeScript, three startup checks and performance checks pass.
An HTML visual fixture projected from the actual component confirms both footer
states at a 390 px viewport; this is not a physical-device layout test.
After the local M5 reload, the installed bundle is 231,612 raw / 57,866 gzip bytes.

The spacing follow-up reduces the icon's layout width from 44 to 18 px and uses
`hitSlop={13}` to retain its horizontal touch area. The resulting visible gap
between timestamp and icon is 8 px rather than 21 px. The existing copy tests
reproduce the oversized control before correction and pass afterward; all 377
tests and required checks pass. M5 has been reloaded with this correction.

### Codex user attachment recovery: verified on M5 (2026-10-13)

Paseo's `projectPluginTimelineItems` receives a native user row with `images`,
but its `sourceTimelineItem` passes only text and message IDs to the plugin.
Our native replacement therefore hides the original attachment rail.
`userMessageHasHostAttachments` cannot protect a row when the metadata has
already been omitted. The same projection exists in both 0.8.0 and 0.11.2;
this is not a newly removed SDK field. Live daemon timeline entries also lack
the app-local attachment metadata, so fetching history cannot restore it.

A focused reproduction combines the exact 0.11.2 host projection with our real
transformer: one native image becomes a plugin row with no images. Reading the
iPhone's private native tree failed to recover attachments after three
corrections. That experiment and its temporary diagnostics have been removed.
The user authorized a separate Codex-only daemon recovery implementation.

`review.user-images` derives the Codex session from the authoritative agent
snapshot. The server streams user records from that session, indexes text hashes,
IDs, timestamps and image references, and associates a request by canonical ID
or a unique exact-text/time match. Repeated captions, including plain messages,
must remain unambiguous. The client cache includes host and agent identity;
released or reused rows cannot receive an older request's result.

Existing materialized images are accepted only from Paseo's content-named
attachment directories. When those files are gone, the matching embedded image
is reconstructed in a plugin-owned temporary directory after validating the
record ID, image hash and MIME. Original files and Codex sessions are read only.
An evicted backup can be regenerated by the existing preview/full-image RPC;
archived rollouts remain discoverable. Cleanup removes only the owned directory.

Bounds: four session indexes and concurrent scans, 2,000 user records / 2 MiB
metadata per index, 256 MiB per scan, 64 MiB per record and a ten-second scan
deadline. Larger sessions start within the most recent 256 MiB and skip the
leading record fragment without buffering it. An append exceeding that budget
resets the recent window. Text/time matching near a clipped start returns
unavailable because an omitted earlier record could make it ambiguous; a
canonical ID still identifies a retained record. Backup payloads use a 32 MiB disk LRU, with at most 512 references and
20 MiB per recovered image. The client metadata cache evicts inactive entries
above 256; pending loads are shared and retries are bounded. Image bytes stay in
the existing bounded preview cache. Recovery errors, unavailable sessions and
ambiguous associations return explicit statuses rather than another message's
image. This relies on Codex's internal JSONL format and UUIDv7 session layout;
other providers are unsupported by this fallback.

Our mobile cards render an 80 px thumbnail rail and open the existing shared
viewer, preserving the 3 MiB image-transfer limit and zoom controls. Desktop
keeps Paseo's native row, attachments, Copy and Rewind. A bounded read-only DOM
adapter reads only its message identity and adds an owned rail when the native
rail is absent. It does not inspect native mobile fibers or replace desktop
content; cleanup removes only the added rail and listeners.

Runtime proof on M5: the real RPC recovered the iPhone-origin image from
«Y ahora? Probemos a ver cómo renderizas esto.» and its thumbnail transferred
10,984 bytes. Desktop inspection showed that image inside its user card; opening
it displayed the shared viewer and zooming reached 200%. The user also confirmed
that the thumbnail appears in the physical iPhone app and opens the viewer.
No Paseo/app changes, commit, push or remote deployment were performed.

Final verification: TypeScript, 392/392 tests, three startup checks and the
performance/import audit pass, with zero forbidden client imports. After the
final `npm run reload`, M5 is enabled and running; the real attachment and preview
RPCs still succeed. The prebundle is 169,885 raw / 55,055 gzip bytes; the installed
bundle is 241,742 raw / 60,730 gzip bytes. The existing size warning compares
against September's baseline. Relative to the clean pre-recovery bundle
(235,484 raw / 59,051 gzip), recovery adds 6,258 raw / 1,679 gzip bytes. The startup
benchmark confirms reduced transfer size versus direct bundling, not faster
compilation. Regression coverage includes ambiguous captions, image-only
messages, concurrent requests, incremental/partial/truncated sessions, archived
rollouts, backup eviction/regeneration, row reuse and complete owned DOM cleanup.

### Paseo 0.11.1 minimum-version follow-up (2026-10-13)

All four remote daemons use 0.11.1. Comparing release commits
`ab10a6694ccf068959d1a6b67b6c915e21a9fe91` (0.11.1) and
`75953250959979b8f088bbca8dbd6ee61d0151b1` (0.11.2) shows unchanged plugin,
client, protocol, server and app JavaScript sources. The patch release changes
package versions and removes the iOS native-text-reflow patch. The SDK stays
pinned to 0.11.2; the runtime minimum is corrected to `>=0.11.1` so those existing
daemons can install the plugin. This does not change the image-recovery or
rendering implementation. The release record in the task state tracks each
daemon's identity, exact plugin revision, ready logs, bundle and RPC verification.
The protocol's actual compatibility check accepts 0.11.1 and 0.11.2 and rejects
0.11.0 for both app and daemon. TypeScript and all 392 tests pass; the M5 reload
is running and serves the same 241,742 raw / 60,730 gzip byte client bundle.

The real M2 Codex session exceeded the initial scan budget during rollout.
A focused regression now covers bounded initial reads, mid-record starts,
unsafe boundary matching, window resets and exact backup regeneration from
absolute offsets. It failed before the bounded-window correction and passes
afterward. The scan and transfer limits are unchanged; earlier messages outside
the retained window remain unavailable. TypeScript and all 393 tests pass; after
the M5 reload, the original iPhone attachment and its 10,984-byte thumbnail still
load successfully. The authored client graph and its installed size are unchanged.

## Previous performance hardening record

Status: base implementation verified; 2026-09-23 follow-up implemented locally with automated verification complete; runtime reload withheld by request; physical iPhone verification pending
Baseline revision: `f09ebdb5cb62c2960edff345d1f21284d090c991` (`main`)
Scope: changes owned by `paseo-inline-review`; no Paseo host changes
Primary clients: Paseo Desktop/Web and compact native clients, especially iPhone

## Implementation result (2026-09-22)

The initial performance work was published in `92c74ce`. The code preserves host-owned attachment rows and does not attempt to hide the native pre-plugin paint, which remains a Paseo lifecycle boundary.

| Phase | Implemented result |
| --- | --- |
| 0 | Added deterministic `npm run perf`, source and installed-bundle size reports, injectable schedulers, operation/byte/cache counters, and characterization coverage. Structural output was identical across three consecutive runs after removing elapsed-time fields. |
| 1 | Replaced per-agent five-second loads with one revision/epoch batch synchronization controller. It singleflights overlapping work, protects dirty agents, pauses in background, refreshes on resume/save recovery, and backs unchanged foreground polling from 15 to 30 to 60 seconds. |
| 2 | Turn-final indexes fetch one 100-entry tail initially and older 200-entry pages only when a mounted row needs them. Page walks and indexes are shared, retained for 120 seconds, invalidated by epoch, and explicitly disposed on plugin cleanup. Fragment topology is indexed by `messageId`, and only the affected rows are notified. |
| 3 | Added a bounded thumbnail RPC and client/server stores with mount delay, singleflight, concurrency 2, stale-result rejection, byte-bounded LRU caches, file-identity verification, retry, and a 100 KiB output cap. Compact remote images and every full-resolution local image require interaction. |
| 4 | Comment and file I/O now use asynchronous handles. Comment mutations use delta saves while the full RPC remains for compatibility. Downloads use 768 KiB compact and 2 MiB desktop chunks, sequential progressive writes, source-version validation, and destination abort on failure. |
| 5 | Added compiled Markdown and inline-token caches bounded by 2,000,000 source characters, completed-message reuse, 50 ms streaming coalescing with immediate final publication, prefix-only collapsed highlighting, large-block virtualization, agent/message comment indexes, and stable re-anchor tracking. |
| 6 | Timeline registration is the first contribution, renderers are registered before transformers can replace native rows, every contribution is cleaned up, and the client import audit excludes server/Node/image-processor code. Added an authoritative installed-catalog size check. |
| 7 | Desktop observes the smallest common timeline ancestor, classifies only relevant mutation scopes, repairs style-only rewrites without a document scan, and replaces the fixed sweep with a 2.5-to-60-second adaptive fallback. Controller election and styling happen before paint; workspace re-entry immediately rebinds and rescans instead of waiting for the fallback. Cleanup restores every owned style, marker, listener, observer, timer, and frame. |
| 8 | The complete automated matrix, 25 repeated lifecycle/concurrency iterations, exact plugin reload, log inspection, and a final Desktop visual check passed. The physical iPhone matrix is still a manual release gate because no iPhone surface is available in this environment. |

### Final measured evidence

- `npm test`: 240 tests passed, including all pre-existing parser/render/persistence contracts and the new synchronization, lazy history, thumbnail, progressive download, streaming, startup-order, pre-paint, and fake-DOM regressions.
- `npm run typecheck` and `git diff --check`: passed.
- Stress: 25 consecutive iterations passed for comment synchronization, thumbnail client/server singleflight and eviction, progressive download abort/order, adaptive sweeps, mutation routing, and turn-index lifecycle.
- Comment synchronization: 1, 9, and 100 agents each produce one RPC per tick; unchanged foreground state backs off to one request per minute and background state produces none.
- Initial turn history: one 100-entry tail request and zero historical requests. Older history uses 200-entry demand-driven pages with a twelve-page safety cap.
- Images: zero automatic full-resolution RPCs. Thumbnail work and client fetches are each capped at two concurrent operations; remounts hit bounded memory caches.
- Markdown: a 500 KiB completed fixture reuses its compiled document on remount; the collapsed 500-line fixture highlights only 40 lines.
- Downloads: a 5 MiB compact transfer uses seven bounded chunks; desktop uses three. Tests prove ordered writes and abort-on-error behavior.
- Plugin: reloaded from this checkout, reported `running`, and logged `Plugin ready` at `2026-09-23T09:46:39.699Z` without a new processor error.
- Desktop: the post-reload timeline rendered at the widened stable width with plugin messages visible and no blank-row regression.

### Re-entry paint follow-up

A real re-entry still exposed three visible phases: native rows, partial plugin styling, and cards. Three red-capable regressions isolated the plugin-controlled causes:

- The elected wide-frame owner used a passive effect, so the controller did not mount until after the first browser paint. Ownership and DOM styling now both use layout effects.
- An already installed wide-frame controller returned without scanning or rebinding when Paseo replaced the workspace DOM. Re-entry now reinstalls synchronously against the current subtree instead of waiting up to the adaptive fallback interval.
- Transformers were installed before their renderers. Renderers now exist first, so a host that publishes registrations incrementally never sees a plugin timeline item without its component.

The installed bundle is 246,418 raw bytes and 52,084 gzip bytes. Twenty local catalog samples measured 1.04 ms median / 2.01 ms p95; twenty parse/compile samples measured 1.90 ms median / 2.19 ms p95. Those values rule out plugin catalog lookup or JavaScript compilation as the source of a large local delay. A cold native frame painted before Paseo loads the client bundle remains host-owned; plugin-local persistence cannot execute early enough to remove it, and caching settings independently would risk painting the wrong saved state.

### Timeline hot-path follow-up (2026-09-23)

The next real-thread profile found two remaining plugin-controlled costs and fixed both behind red-capable regressions:

- The initial timeline tail was reduced from 300 to 100 entries. On this thread the measured response fell from 2.84 MiB / 47 ms median to 0.86 MiB / 25.8 ms median, approximately 70% fewer bytes and 45% less local latency.
- Demand-driven historical pages were reduced from 400 to 200 entries. The measured page fell from 3.82 MiB / 60 ms to 1.93 MiB / 28 ms. Existing cancellation, retry, shared-walk, epoch, and final-card tests remain unchanged and green.
- Fragment topology subscriptions are now keyed by `sourceKey`, with a separate `messageId` index for the only siblings whose card position can change. The 300-row benchmark fell from 90,000 subscriber callbacks to 300 and no longer scans every mounted fragment to find siblings.
- Index retention, agent status, fragment mounting, and topology updates now use layout effects so a warm index can apply the correct card state before the next paint.

Verification for this follow-up: 240 tests, TypeScript, `git diff --check`, 25 repeated focused lifecycle/fan-out runs, 25 repeated pre-paint contract runs, exact plugin reload, clean `Plugin ready`, and Desktop inspection of agent and user cards. The installed bundle is 259,296 raw bytes / 54,972 gzip bytes, an increase of 3,266 raw / 610 gzip bytes over the previously installed build. Physical iPhone verification remains pending.

### Scoped notification and observer follow-up (2026-09-23)

A later profile of a 300-row timeline and the live Desktop DOM found three remaining per-row or document-wide costs. This follow-up keeps all visible contracts unchanged:

- Comment snapshots and subscriptions are now indexed by `agentId` plus message identity. Updating one comment wakes only the row whose snapshot changed; relocating an id-less streaming comment wakes the old and completed sources.
- The detailed `MutationObserver` now follows the lowest common ancestor of widened timeline rows instead of the complete document body. A shallow parent sentinel detects timeline-root replacement and rebinds the detailed observer. Cleanup still disconnects the observer and restores every owned style.
- Ordinary assistant rows retain the same stable outer shell but no longer mount the three control states, clipboard timer, or cleanup effect used by final cards. The interactive child exists only when the row is part of a final card, and repeated pointer movement while already hovered is deduplicated.
- The observer now listens for `data-testid` assignment as well as style changes. This covers the host sequence where a row is inserted first and identified as `user-message` later; previously that sequence could leave the native bubble unstyled until unrelated activity woke the fallback sweep.

Measured and automated evidence:

- A single comment mutation with 300 mounted source subscriptions now emits 1 callback instead of 300: a 99.67% notification reduction.
- The observer fixture mirrors the captured Desktop shape: 6,037 body descendants, 441 timeline descendants and 34 widened rows. The detailed observed subtree is 13.69 times smaller (92.70% fewer descendants), plus one shallow replacement sentinel.
- The complete suite passes with 245 tests, including targeted regressions for source relocation, late marker assignment, root replacement, reversible cleanup and passive ordinary rows. The four focused files also pass 25 consecutive iterations. TypeScript and `git diff --check` pass.
- The client-source proxy changed by +5,009 raw / +1,139 gzip bytes relative to `d335ce2`; it remains free of forbidden server, Node and image-processor imports. An authoritative installed-bundle measurement is intentionally deferred because the user requested no plugin reload.

Before this follow-up was loaded, Paseo Desktop visibly showed a new image-bearing user message with the native bubble while the daemon still reported the plugin as `running`. That state was captured and left untouched. The late-`data-testid` regression reproduces a plugin blind spot consistent with the symptom, but the updated client has deliberately not been reloaded or visually validated yet.

### Bundle warning analysis

The installed client bundle changed from 216,783 to 246,418 raw bytes and from 45,806 to 52,084 gzip bytes: +13.67% raw and +13.71% gzip. This deliberately trips the 10% warning and adds 6,278 gzip bytes once per plugin load. The catalog audit proves the client artifact does not contain `sips`, server image-processing code, or Node imports. The growth is the bounded client synchronization, lazy-history, thumbnail, cache, coalescing, and lifecycle logic; it removes repeated traffic that previously reached about 629 KiB per minute for nine comment buckets and prevents an automatic 5 MiB image from becoming about 6.67 MiB of base64. Given that recurring reduction and the absence of a supported client chunking contract, the warning is accepted rather than weakening the runtime controls.

### Decision gates resolved

- `sharp` was rejected after the clean installed plugin failed to load its Darwin arm64 runtime twice. It was removed from the manifest and lockfile. The production processor is an isolated macOS `sips` adapter; other daemon platforms return an explicit thumbnail-unavailable error while preserving the full-image action. Animated inputs deliberately use a static first-frame preview.
- A disk thumbnail cache was not added: the measured bounded memory caches remove remount work, while a cold restart costs one bounded platform process per cache miss. There was no evidence that justified persistent data and cleanup complexity.
- Generic text compression was rejected after a measured round trip. Revision metadata, delta saves, thumbnails, and smaller chunks remove the large payloads without adding a client decompressor or double-compressing images.
- Two-chunk download prefetch was not added because ordered sequential writes already bound frames and no high-latency measurement justified parallel reads over the shared WebSocket.
- The native-to-plugin flash cannot be fully removed from this repository. Registering the timeline first, making renderers available before transformers, and applying web styling in the pre-paint layout phase remove the plugin-controlled intermediate states; caching or preloading the bundle before the first native timeline paint requires a Paseo host hook.

### Remaining release proof

Run the Phase 8 physical-iPhone matrix before release: cold/warm open, fast history scrolling, zero/one/three-image messages, thumbnail/full viewer, background/resume, reconnect, and cross-device comment edit/delete. Native contracts are covered by regression tests, but a real-device pass has not been observed here and is not represented as complete.

## Goal

Reduce the plugin-controlled portion of chat startup time, scrolling work, network traffic, daemon blocking, and memory use without changing the current review workflow or timeline semantics.

The host paints its native timeline before it installs plugin transformers. The plugin cannot remove that initial host-owned paint. This plan therefore targets the work that begins once the client contribution is evaluated: background synchronization, timeline history indexing, image transfer and decoding, Markdown rendering, file I/O, and desktop DOM maintenance.

## Baseline evidence

Record these measurements again immediately before implementation so the comparison uses the same device, chat, daemon, and revision:

- The current client bundle is approximately 216,783 bytes uncompressed and 45,806 bytes with gzip in the local measurement. Bundle transport compression is owned by Paseo and must not be assumed.
- With nine agents, `client/pills.tsx` can issue 54 plugin RPCs every 30 seconds: one load per agent every five seconds. The current persisted data contains 57 comments and 12 tombstones across nine response buckets; one compact polling round is approximately 52,394 bytes, or approximately 629 KB/minute per active client before protocol framing.
- One turn-final index requests a 300-entry tail and can eagerly request twelve 400-entry historical pages: up to 5,100 entries per index creation.
- Local inline Markdown images are read in full, base64-encoded, and transferred as soon as their component mounts. Base64 adds approximately 33.3% to the byte count before JSON and client-side copies. A 5 MiB image becomes approximately 6.67 MiB of base64 text.
- Three representative screenshots resized to a 640 px JPEG thumbnail were reduced by 85.3%, 89.8%, and 29.8%. The last source was already only 592 px wide.
- On the current Mac, representative 500 KB inputs took approximately 19.8 ms for inline Markdown parsing and 24.7 ms for syntax highlighting. These are comparison baselines, not iPhone performance claims.
- Current daemon metrics show about 73,000 timeline items in total and more than 30,000 for the largest agent. This makes repeated eager history work material.

Add `scripts/perf-baseline.ts` and an `npm run perf` command in Phase 0. The script must report operation counts, input/output bytes, cache hit rates, and elapsed time, but normal correctness tests must not fail on wall-clock thresholds.

## Contracts that must not regress

Every phase must preserve these behaviors unless this plan explicitly changes the image loading policy:

- Assistant messages continue to render their complete text while streaming and after completion.
- Only the last assistant message after the last tool call of a completed turn receives the final card; earlier assistant/tool fragments remain in order.
- Live fragments that consolidate into one historical assistant message still form one visual card without blank rows or duplicate cards.
- Plain user messages retain their current desktop and native cards. Rows with host-owned attachments stay with the native Paseo renderer; the plugin must not discard attachments it cannot read.
- Review comments retain ordering, pending/sent state, revisions, list-item anchors, cross-device merge behavior, and tombstone protection against resurrection.
- A successful send is never reported as unsent merely because persistence is delayed; a persistence failure remains visible to the caller.
- Plugin cleanup flushes pending writes and removes timers, subscriptions, queues, observers, and cache-owned resources.
- Local text previews, image previews, external links, progressive downloads, file-version checks, and the native/desktop viewer continue to work.
- Desktop wide-frame behavior and user-message layout remain stable across React remounts. Compact native clients must not execute DOM code.
- Themes, accessibility labels/roles, keyboard behavior, selection, hover controls, compact spacing, and error/loading states remain intact.
- Plugin runtime boundaries remain valid: client code cannot import server or Node modules, server code cannot import client modules, and shared contracts remain JSON/Zod compatible.

## Verification discipline

For each phase:

1. Add a characterization test for any current behavior being refactored.
2. Add a focused regression or operation-count test that is red-capable for the inefficiency being addressed. Run it and record the expected failure before changing production behavior.
3. Make the smallest implementation change that turns it green.
4. Run the focused test, every test for the touched subsystem, then the complete suite and TypeScript.
5. Inspect the diff and compare the relevant `npm run perf` scenario against the recorded baseline.
6. Reload the exact local plugin installation, require `running`, inspect plugin logs, and test the real UI on desktop and iPhone when the phase affects rendering or networking.
7. Stop and investigate if behavior changes outside the phase, if the performance metric does not improve materially, or if a third correction for the same failure would be required.

Keep phases in separate commits during implementation so each optimization can be reverted independently. Committing or publishing those future changes still requires the authorization in effect when implementation starts.

## Phase 0: deterministic performance harness and characterization

### Purpose

Create repeatable signals before changing architecture. Prefer counts and payload sizes over timing assertions in CI.

### Changes

- Add `scripts/perf-baseline.ts` with fixed synthetic fixtures for:
  - comment synchronization across 1, 9, and 100 agents;
  - turn histories with recent and deeply historical final messages;
  - Markdown with 10 KB, 100 KB, and 500 KB bodies;
  - collapsed and expanded code blocks;
  - local images of 100 KiB, 1 MiB, and 5 MiB;
  - file downloads with deterministic chunk sizes.
- Report RPC count, timeline pages/entries requested, bytes transferred, parse/highlight invocations and input lengths, cache hit/miss counts, maximum concurrent work, and cleanup state.
- Add test-only injectable clocks/schedulers and counters at the ownership boundaries. Do not leave production debug logging or message/path contents in logs.
- Add or strengthen characterization coverage in:
  - `test/review-store.test.ts`
  - `test/server-review.test.ts`
  - `test/turn-final-store.test.ts`
  - `test/markdown.test.ts`
  - `test/render-contract.test.ts`
  - `test/wide-frame.test.ts`

### Red-capable regression signals

The baseline harness records the current counts without making the normal suite permanently red. At the start of each implementation phase, promote the relevant target below into a normal regression test, run it once to observe the expected failure, and then implement the fix in the same phase.

- Nine agents require no more than one comment-sync RPC per synchronization tick. This must fail against the current per-agent poller.
- Initial turn-index startup performs one tail request and no historical request until a mounted message needs older data. This must fail against the current eager backfill.
- A compact local-image row performs no full-image RPC before explicit full-view interaction. This must fail against the current `LocalMarkdownImage` effect.
- A collapsed 500-line code block sends no more than the visible prefix to the syntax highlighter. This must fail against the current full-block highlighting.

### Exit criteria

- `npm run perf` produces stable structured output across three consecutive runs.
- The harness can demonstrate the four current violations; each target becomes a failing normal test immediately before its corresponding fix.
- Existing tests remain green after test seams are introduced.

## Phase 1: replace per-agent polling with revision-based batch synchronization

### Design

- Add a `review.sync-comments` RPC in `shared/review.ts` that accepts all known agent revisions in one request and returns only changed agent buckets.
- Give the server an opaque process epoch plus a monotonically increasing revision per agent. Persisted comments remain backward compatible; a daemon restart changes the epoch and forces one full refresh instead of requiring a risky store migration.
- Increment an agent revision only when the merged comments or tombstones actually change.
- Add a `client/comment-sync.ts` controller that owns:
  - one in-flight synchronization promise;
  - coalescing of overlapping ticks into one trailing synchronization;
  - a foreground interval and a slower unchanged-data backoff;
  - jitter so multiple devices do not synchronize on the same boundary;
  - pause/resume through React Native `AppState`, after verifying that the installed client runtime exposes it;
  - immediate synchronization after reconnect/resume and after a failed save recovers;
  - cleanup of timers and listeners.
- Keep local optimistic mutations and current save ordering. Do not allow a poll response to overwrite a dirty local agent.
- Register pills for all existing agents as today, but make label hydration consume the one shared synchronization result.

### Regression tests

Add `test/comment-sync.test.ts` covering:

- 1, 9, and 100 agents produce one RPC per tick.
- An unchanged revision returns no comments and does not notify subscribers.
- A change to one agent returns and hydrates only that agent.
- Two concurrent ticks share one request and retain one trailing refresh.
- Background state cancels the timer; resume performs exactly one immediate sync.
- Errors back off without discarding local state; success resets the backoff.
- Cleanup prevents any later request.
- A pending local save prevents stale remote hydration and is refreshed after the save completes.
- A daemon epoch change forces one complete refresh.

Extend `test/server-review.test.ts` and `test/review-store.test.ts` for revision increments, no-op saves, tombstones, stale edits, and restart epochs. Keep every existing persistence/concurrency test.

### Acceptance criteria

- Nine agents produce one RPC per tick, not nine.
- An idle foreground client produces at most four comment-sync RPCs per minute; a background client produces none.
- Unchanged polling responses carry revision metadata only.
- Cross-device edits, deletions, and sent-status changes become visible within the documented foreground interval.

### Rollback boundary

The old `loadCommentsRpc` may remain temporarily as a compatibility fallback during this phase, but the client must use only one strategy at a time. Remove the fallback after real desktop/iPhone verification.

## Phase 2: make turn-final history demand-driven and retain indexes safely

### Design

- Replace eager `backfillOlder()` with `ensureKnown(messageId, text)` requests triggered by mounted final-fragment candidates.
- Fetch the 100-entry tail once. Fetch older 200-entry pages only until the requested mounted message is found, history ends, or the existing safety cap is reached.
- Deduplicate simultaneous lookups for the same agent and share fetched pages across all mounted rows.
- Cache page identities and final classifications by agent/epoch/message identity. Invalidate them on timeline epoch replacement rather than every row remount.
- When the last row releases an index, keep it alive for a short grace period (initial target: 120 seconds). A remount inside the grace period reuses it and cancels disposal.
- Add an explicit plugin-level `disposeTurnIndexes()` and call it from `index.client.tsx` cleanup so plugin reload never leaves timers/subscriptions alive.
- Preserve the current 400 ms coalescing of live updates and serialized refresh behavior.
- Never guess finality while an older lookup is incomplete. The temporary state remains an ordinary message, then upgrades to the card when proven.

### Regression tests

Extend `test/turn-final-store.test.ts` with an injected clock and fixtures for:

- Initial startup performs one tail request and zero `before` requests.
- A recent final message is classified from the tail without backfill.
- A mounted old message fetches only the pages necessary to reach it.
- Two mounted old messages share one page walk.
- Releasing and remounting within 120 seconds reuses the subscription and cache.
- Expiry or plugin cleanup releases subscriptions, timeouts, and cached fragments exactly once.
- Timeline epoch replacement invalidates stale final classifications.
- An old lookup finishing after disposal cannot publish state.
- Failures remain retryable and do not create concurrent refetches.
- Existing reused-ID, tool-tail, merged-history, live-fragment, idle/running, and streaming cases remain green.

### Acceptance criteria

- Opening a current conversation requests only the tail.
- Scrolling recent history does not start a full 5,100-entry backfill.
- Re-entering a conversation within the grace period issues no duplicate bootstrap request.
- Historical cards remain correct when reached.

## Phase 3: two-stage image loading with server thumbnails

### Policy

- Full-resolution images must never be fetched automatically while a compact timeline scrolls.
- Compact local images may automatically request a bounded thumbnail after the row remains mounted briefly; full resolution requires an explicit press into the viewer.
- Compact remote HTTP images show a load affordance and do not assign the remote URL to React Native `Image` until pressed, because the plugin server cannot safely thumbnail arbitrary remote URLs.
- Desktop may automatically load thumbnails, but should also avoid transferring a full local image merely to render a small inline card.
- Host-owned user-message attachments remain with Paseo's native renderer. This phase must not replace or hide them because their bytes and URLs are not exposed reliably to the plugin transformer.

### Server design

- Add a separate `review.local-image-preview` RPC rather than overloading download semantics. Input includes path, maximum pixel edge, quality, and an optional known file version. Output includes original dimensions/size when available, file version, output MIME type, thumbnail base64, and thumbnail byte size.
- Keep `review.open-local-file` full-image behavior for explicit viewer actions and backward compatibility.
- Introduce a server-only image processor interface so tests use a deterministic fake.
- Run a packaging spike before selecting the production processor:
  - Prefer `sharp` only if a clean plugin install, reload, Apple Silicon daemon execution, and repository lockfile remain reliable.
  - Keep it server-only and prove it is absent from the client bundle.
  - If the dependency gate fails, ship on-demand full images first and use a clearly isolated macOS `sips` adapter only if portability requirements are explicitly narrowed. Do not silently invoke unavailable system tools.
- Target a 640 px maximum edge for 160 px compact previews at high-density display scale. Start with a 100 KiB output target and documented quality floor; preserve alpha or choose a compatible fallback format when JPEG would be incorrect.
- Detect images by signature as today. Handle PNG, JPEG, GIF, and WebP deliberately; for animation, either return a documented first-frame thumbnail or a placeholder.
- Use asynchronous file handles and verify device/inode/size/mtime/ctime before and after processing.
- Add singleflight deduplication and a priority queue with maximum processing concurrency 2.
- Add a byte-bounded in-memory LRU cache keyed by file identity plus transform parameters. Initial limit: 32 MiB. Cache failures only briefly, if at all.
- Add a hashed, bounded disk cache only after measuring that warm app restarts still regenerate material work. Initial proposal: 128 MiB under the plugin data directory with atomic writes and LRU cleanup. Disk caching is a separate substep and must not block the first thumbnail release.

### Client design

- Add `client/image-preview-store.ts` as the shared owner of thumbnail state, request deduplication, bounded cache, stale-response rejection, retry, and cleanup.
- Mounting starts only the permitted thumbnail policy; it never starts a full-image RPC.
- Limit client thumbnail fetches to two concurrent requests and prioritize mounted rows. Ignore results for rows no longer interested, even if the RPC cannot be canceled.
- Cache by path plus returned file version, bounded by bytes and entry count. Invalidation must fetch a fresh thumbnail when the file changes.
- Preserve loading, error, accessibility, press, and full-view states. An error offers retry and never falls back to silently downloading the full image.
- File-preview tabs and the compact modal may show a cached thumbnail immediately, then fetch full resolution only after explicit viewer interaction.

### Regression tests

Add `test/image-preview-store.test.ts` and extend server/render tests for:

- Compact mount causes no full-image RPC.
- Desktop and compact policies request only a thumbnail automatically.
- A press requests full resolution once and opens the existing viewer.
- Remote compact images do not load before interaction.
- Two rows for the same file share one thumbnail request.
- Queue concurrency never exceeds two and visible work is not starved by stale queued work.
- Unmount/disposal prevents stale state publication.
- Cache hit, eviction, changed-file invalidation, retry, unsupported format, processor failure, and oversized output.
- The server never returns more thumbnail bytes than its configured cap.
- The server rechecks file identity and rejects a file replaced during processing.
- Existing normal file preview still identifies images rather than generic binary data.
- Existing downloads and explicit full-size viewer behavior remain unchanged.
- Host-owned user attachments still bypass the custom user-message card.

### Visual verification

On desktop and iPhone, inspect messages containing zero, one, and three images; short and multiline text; portrait and landscape images; missing files; slow responses; light and dark themes. Verify spacing, viewer navigation, accessibility labels, and that fast scrolling does not start full-image transfers.

### Acceptance criteria

- Zero automatic full-image bytes during compact scrolling.
- Representative 1–5 MiB screenshots transfer a thumbnail near or below 100 KiB before viewer interaction.
- Returning to a cached image causes no new generation and no new transfer while its cache entry is valid.
- Thumbnail generation never blocks unrelated comment or file RPCs behind synchronous file I/O.

## Phase 4: asynchronous persistence, delta saves, and bounded file transfers

### Design

- Replace `openSync`, `readSync`, `statSync`, and synchronous comment writes with `node:fs/promises` equivalents while preserving file identity checks and atomic rename.
- Keep one serialized persistence chain. Resolve a save only after its atomic replacement has completed; retain current cleanup retries and failure propagation.
- Add a delta save RPC containing comment upserts and tombstone IDs instead of sending the entire agent list after every mutation. Continue comparing comment revisions server-side so stale devices cannot overwrite newer comments.
- Preserve the existing full-snapshot save temporarily for migration/recovery and remove it only after real cross-device verification.
- Keep the 5 MiB server maximum as a compatibility safety rail, but let clients request smaller chunks. Start compact/native downloads at 512 KiB–1 MiB and desktop at 2 MiB, then measure.
- Keep progressive writes ordered and sequential initially. Test a maximum two-chunk prefetch only if high-latency measurements show meaningful improvement; do not add unbounded parallel reads over one WebSocket.
- Do not gzip/JPEG/PNG/WebP payloads. Images are already compressed and resizing dominates generic compression.
- Add a measured experiment for large text payload compression only. It must include decompression cost and client-bundle cost; reject it unless end-to-end bytes and latency improve materially. Avoid adding a client compression library merely to reduce small comment payloads already eliminated by revision sync.

### Regression tests

- Async reads never exceed the requested chunk or preview cap.
- File descriptors close on success, error, timeout, and file replacement.
- Same-size replacement between chunks is still rejected.
- Progressive destination writes remain ordered and abort on any failed chunk.
- Delta saves preserve unsent edits, sent-state transitions, tombstones, list anchors, and deterministic conflict resolution.
- Concurrent saves remain serialized; the newest local revision wins.
- Cleanup performs the final dirty save and retains three-attempt recovery.
- A corrupt or unavailable store still fails closed and is never overwritten as empty.
- Old persisted store files load without migration loss.

### Acceptance criteria

- Large image/file reads no longer block the plugin server event loop synchronously.
- One comment mutation transfers only the changed records/tombstones.
- Mobile file transfers do not create multi-megabyte JSON frames while preserving throughput and integrity.

## Phase 5: compile Markdown once and avoid hidden full-code work

### Design

- Introduce a compiled Markdown document representation containing block structure and inline tokens. Renderers consume it instead of repeatedly calling `parseInline()`.
- Parse a single-image paragraph once; remove the current repeated tokenization used for detection and rendering.
- Cache completed-message documents in a character/byte-bounded LRU keyed by stable message identity plus text hash. Do not cache partial streaming text globally.
- Coalesce streaming parse/render updates to one scheduled update per frame or a measured 50–100 ms interval while always displaying the final complete snapshot immediately.
- For collapsed code blocks, highlight only the visible prefix. Compute the remainder only after expansion.
- Preserve the 20,000-character per-line plain-text fallback. Virtualize expanded large blocks and avoid constructing React elements for off-screen lines.
- Add comment indexes by agent/message/source so each rendered message does not filter the complete global comment array.
- Track completed comment re-anchoring so stable messages do not repeatedly scan and save unchanged anchors.

### Regression tests

- Run the full existing Markdown/parser corpus unchanged.
- Assert that one render parses each paragraph line at most once.
- Assert that a collapsed 500-line block passes only the visible prefix to the highlighter; expansion processes the full block exactly once.
- Assert cache hits for identical completed messages and invalidation for changed text/message identity.
- Assert bounded eviction by total text size, not only entry count.
- Assert streaming updates coalesce but the final complete text is never delayed or omitted.
- Cover nested emphasis, links/images, tables, alerts, quotes, details, footnotes, long lines, unknown languages, and unclosed streaming fences.
- Verify comment indexing and re-anchoring for message IDs, id-less streaming fragments, list items, edits, deletions, and hydration.

### Acceptance criteria

- No full-block highlighting occurs while a large code block is collapsed.
- Completed history remounts reuse compiled Markdown.
- The 100 KB and 500 KB benchmark scenarios show fewer parser/highlighter input bytes and invocations; record timing as supporting evidence, not the sole proof.
- Markdown visual output remains unchanged on representative desktop and iPhone messages.

## Phase 6: client startup and bundle discipline

### Design

- Keep timeline transformer/renderer registration synchronous and move it before nonessential panel setup only if the Phase 0 instrumentation shows a measurable registration delay. Current warm measurements suggest this is a micro-optimization.
- Ensure all image-processing dependencies are reachable only from `index.server.ts`; verify the client bundle does not contain processor code.
- Audit the large client modules for dead exports and duplicated parsing/style data. Remove only code proven unused.
- Do not attempt dynamic client chunks unless the current Paseo plugin contract explicitly adds support; the current contract supplies one client bundle.
- Do not manually compress the client bundle because Paseo expects executable source. Bundle/catalog transport compression is host-owned.
- Add a size report and a warning threshold for unexpected growth. A performance feature may grow the server bundle, but client growth over 10% requires explicit analysis.

### Regression tests

- Import-boundary audit: no client-to-server/Node imports and no native image processor in the client artifact.
- Contribution cleanup remains idempotent and removes every registration/controller.
- Timeline transformers stay synchronous and deterministic.
- TypeScript validates against the documented Paseo `>=0.8.0` contract.

### Acceptance criteria

- The client bundle does not materially grow because of server thumbnails or synchronization logic.
- `contribute()` performs no network/file work synchronously and registers the timeline before starting background synchronization.

## Phase 7: reduce desktop-only DOM maintenance

### Design

- Keep this phase isolated from native changes; `client/wide-frame.ts` remains gated to web.
- Observe the smallest stable timeline root that contains widened rows rather than all of `document.body`, if the real Paseo DOM provides one.
- Restrict mutation scans to added/style-changed relevant ancestors and retain the current marker-based idempotence.
- Replace the unconditional 2.5-second full sweep with an adaptive fallback that backs off after stable passes and resets on relevant host mutations or resize.
- Preserve exact cleanup of every inline style, dataset marker, observer, resize listener, media-query listener, timer, and animation frame.

### Regression tests

Extend `test/wide-frame.test.ts` with a behavioral fake DOM rather than adding more source-pattern assertions:

- Unrelated document mutations perform zero timeline scans.
- A host rewrite of one widened row repairs only the affected scope.
- Repeated application is idempotent and does not accumulate padding/width changes.
- Adaptive sweeps back off and wake on a relevant mutation.
- Cleanup restores all original styles and prevents later callbacks.
- User-message images, hover controls, overflow constraints, tool-call rows, zoom, resize, and remount behavior retain their current contracts.

### Acceptance criteria

- No periodic full-document query occurs every 2.5 seconds during an idle desktop session.
- The flaky width regression remains fixed during streaming, virtualization, zoom, and workspace changes.

## Phase 8: full integration and performance validation

### Automated matrix

Run after every phase and again on the final combined tree:

```bash
npm run typecheck
npm test
npm run perf
git diff --check
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/
```

Inspect every DOM audit hit; only the guarded web module may contain those APIs.

Add repeated stress runs for concurrency/lifecycle-sensitive tests, for example 25–100 iterations of comment synchronization, index retain/release, thumbnail singleflight, cache eviction, plugin cleanup, and file replacement. A timing test is acceptable only when the injected scheduler makes it deterministic.

### Real Paseo matrix

Before declaring the work complete:

1. Typecheck before every plugin reload.
2. Reload the exact `inline-review` installation without restarting the daemon.
3. Require `Plugin ready`/`running` and inspect plugin logs for initialization, RPC, cleanup, and processor failures.
4. On Desktop/Web, exercise wide and narrow layouts, light and dark themes, hover/focus/keyboard behavior, streaming, a completed turn, historical scrolling, plugin reload, workspace switching, local/remote links, text/image/binary previews, and progressive download.
5. On iPhone, cold-open and warm-open a long chat; scroll rapidly through messages with no images, one image, and three images; open a thumbnail and full viewer; background/resume the app; disconnect/reconnect; send/edit/delete comments across devices; and verify compact spacing and safe areas.
6. Confirm native user messages with host-owned attachments still show every attachment and action.
7. Confirm older final cards remain correct when their history is reached lazily.

### Final measured gates

- Comment synchronization: at most one RPC per tick, at most four idle-foreground ticks per minute, zero background ticks, and changed-agent-only response bodies.
- Initial history: one tail fetch per agent index and no older pages until a mounted row requires them.
- Images: zero automatic full-resolution transfers on compact; bounded thumbnail size/concurrency; cache reuse on remount.
- Rendering: collapsed code highlights only visible lines; completed Markdown uses the compiled cache.
- Lifecycle: no timers, subscriptions, observers, file handles, queued processors, or dirty writes survive plugin cleanup.
- Reliability: the full existing suite plus all new regression tests pass; TypeScript and `git diff --check` pass; the installed plugin is running; both desktop and iPhone checks pass.

## Risks and decision gates

- **Native image dependency:** do not accept `sharp` until cold installation and runtime loading are proven on the supported daemon platforms. Failure falls back to the already useful on-demand policy, not full automatic images.
- **Host attachment ownership:** the plugin cannot optimize bytes for native user-message attachments without a richer Paseo contract. Keep those rows native and report this separately rather than reconstructing incomplete cards.
- **Initial native-to-plugin flash:** the plugin can shorten its own work after installation but cannot eliminate the host's pre-plugin render. Do not claim that these phases remove that host lifecycle gap.
- **Cross-device freshness:** reducing polls must not silently make synchronization unreliable. Revision/epoch tests and real two-device checks are mandatory.
- **Cache correctness:** every cache needs explicit byte bounds, invalidation identity, ownership, and cleanup. No unbounded path/text/data-URI maps.
- **Parallelism:** use bounded concurrency only where work is independent. Prefer batching over parallel RPC bursts and preserve sequential ordering for writes and downloads unless measurement proves a safe gain.
- **Compression:** treat it as a measured experiment. Do not add CPU, dependencies, or base64 layers when deltas, thumbnails, or smaller chunks remove more bytes.

## Expected implementation order

Implement in this dependency order:

1. Phase 0 measurement and red-capable tests.
2. Phase 1 comment synchronization.
3. Phase 2 turn-history indexing.
4. Phase 3 on-demand/thumbnail image pipeline.
5. Phase 4 async I/O, delta persistence, and transfer sizing.
6. Phase 5 Markdown/render work.
7. Phase 6 bundle/startup audit.
8. Phase 7 desktop observer optimization.
9. Phase 8 combined desktop/iPhone validation.

Do not begin a later phase to hide an unresolved regression in an earlier one. Re-baseline only after a phase is verified, and keep both the original baseline and the cumulative result in the performance report.
