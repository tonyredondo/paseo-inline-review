# paseo-inline-review

A [Paseo](https://paseo.sh) plugin for commenting on agent responses inline and sending the comments back as a review.

**Requires Paseo 0.22.3 or later on both the app and daemon.** The client uses
the 0.22.3 plugin SDK. Enable plugins on the daemon and allow the plugin in
each app where you want to use it.

Your messages appear in blue on the right, sized to fit their text. Sent
reviews start collapsed in a full-width blue row with the comment count
and send time. Expand a review to see each passage above your comment.
Replies from the agent you’re chatting with keep the usual review controls. Messages
from other agents start collapsed in a violet row. Select the sender to read
the full message, copy it or collapse it again.

## Review a response

1. **Pick a passage.** Cmd-click on macOS, Ctrl-click on Windows or Linux, or
   double-tap on touch screens. You can comment on paragraphs, list items,
   code lines, headings, quotes, callouts, footnotes and table cells. Images
   and details sections have comment buttons. Use **Comment on response** for
   feedback on the whole answer.
2. **Save a comment.** Press Cmd/Ctrl+Enter in the editor to save or Escape
   to cancel. Pending comments appear inline and in the workspace badge.
   Comments stay in the review until you send, mark or delete them.
3. **Open the review panel** by searching for **Open review** in the
   Command Center. Edit the comments, reopen a sent comment, or add an
   optional note. The tab preserves the note when you switch away.
4. **Send** the pending comments and the note, or press Cmd/Ctrl+Shift+Enter
   in the note field. General feedback comes first. When comments are pending,
   use **Send review** above the composer to send them without a note. The
   button reads **Queue review** while the agent is busy. All three actions
   use the queue. An idle agent starts immediately and a busy agent finishes
   its current turn first.

**Insert in composer** appends the review to the existing draft so you can
edit it before sending. Insertion leaves the comments pending. If you send
the draft yourself, use **Mark all as sent** in the review tab. Editing a
sent comment reopens it. **Clear** asks for confirmation before deleting
the agent’s comments and the current note. If the list changes while you
decide, review the updated list and confirm again.

If another device changes or deletes a comment while you edit it, the
editor keeps your draft. Choose **Save as new** to add it as a separate
comment or **Cancel** to discard your draft.

**Sent comments stay in the review for 30 days.** The clock starts when
Paseo accepts the review, including a queued review, or when you mark the
comments as sent. Older sent comments without a delivery date get 30 days
from the first time the updated plugin loads them. Pending and reopened
comments never expire. Sending a reopened comment starts a new 30-day
period. Cleanup leaves the messages in your chat intact.

The interface follows Paseo’s language (English and Spanish) and font sizes.
Under **Settings → Plugins → Inline review**, you can hide quick send, show
a pending count below the chat, or switch between Paseo’s file viewer and
the plugin preview for workspace files. Each device has its own settings.
Paseo controls the reading width under **Appearance → Layout → Content width**.

## Read a long reply by section

Long, finished replies open in **Sections** by default when they take up
most of the window and have at least two distinct headings at the same
level, each with content. Other replies stay in full view.

The introduction stays visible. Open as many sections as you like under
the original Markdown headings. Each heading shows its pending comment
count. A section stays open while you edit a comment in it.

Choose **Full** at the top of the card to read or search the entire reply.
Switch back with **Sections** at the top or **Read by section** at the
bottom. **Copy** always copies the entire reply.

To start in **Full** on this device, turn off **Open long replies with
headings by section** in the plugin settings.

## Working with several hosts

Install the plugin on each daemon you use. Devices connected to the same
daemon share its comments and their pending or sent status. Each daemon
keeps its own store, even when two hosts have projects with the same name.
The workspace badge counts pending comments on that host. Links such as
`~/guide.md` open the file in the home directory of the agent’s host.

When a connection drops or another device changes a comment, the plugin
refreshes the review before you can send it or insert it into a draft.
If the refresh fails, open the review panel and choose **Retry**. Your edits
stay in the editor while you wait.

## Files, images and storage

- Follow a workspace link to open the file at the referenced lines. The
  plugin keeps a separate preview for images, archives and files outside the
  workspace. It supports Markdown previews, syntax highlighting and image
  zoom. Opening another line in the same file reuses its tab.
- Browsers with a file save picker can download local originals up to 1 GiB.
  Transfers use binary chunks with progress and stop if the file changes.
  Viewer transfers are capped at 3 MiB on compact layouts and 5 MiB on
  desktop. macOS daemons can generate smaller previews without changing
  the original. On hosts without thumbnail support, you can still open
  recovered attachments within the viewer limit.
- On the web and desktop, select **View gallery** next to a message with
  two or more attached images to browse them together. You can still open
  individual attachments in Paseo’s viewer.
- Consecutive images in an agent’s reply share a gallery, even when they
  arrive in separate messages during the same turn. Text, tool calls and
  other activity start a new group. On compact screens, select **Load
  previews** to see the photos. Each comment stays with the selected image
  in its original message.
- For missing attachments, the plugin checks the public timeline first.
  For Codex, it can recover an image from the local session on the daemon
  when there is a unique match. Older or ambiguous images may be unavailable.
- The daemon stores comments, quoted passages and manual deletions in
  `$PASEO_HOME/plugin-data/inline-review/comments.json`. The default home
  is `~/.paseo`. When comments expire, the daemon removes their text and
  quotes. It keeps only IDs and revision numbers in the adjacent `expired/`
  directory so an offline device cannot restore an old copy. Back up the
  whole `inline-review/` directory together.
- If a save fails, the panel shows a warning and retries automatically.
  Keep the app open until it clears. Comments reach the agent only through
  a message you send.

## Install

To install the repository’s published default branch, run the following
command on the host.

```bash
paseo plugin install github:tonyredondo/paseo-inline-review
```

Managed installs run `npm ci --ignore-scripts` and `npm run build:client`
from the manifest. For an unpublished branch, run these commands from its
checkout on the host. The npm `prepare` hook builds the client locally.

```bash
npm ci
paseo plugin install "$PWD"
```

## Development

```bash
npm ci
npm run dev                 # watch client/ and shared/ and rebuild on changes
npm run typecheck
npm test
npm run reload              # build, typecheck, then reload the plugin
paseo plugin logs inline-review
```

The authored client entry is `client/plugin-entry.tsx`.
`client/generated-entry.js` is an ignored, minified build artifact consumed by
the stable `index.client.tsx` entry. Never edit it by hand. Run
`npm run build:client` once or keep `npm run dev` active while editing.
Typechecking, testing, benchmarking and reloading rebuild the entry.

```bash
npm run benchmark:startup   # direct bundle versus the two-pass minified entry
npm run perf                # rendering, stores, scanner cache and transfers
npm run size:client         # minified transfer proxy and client import boundary
npm run size:installed      # bundle served by the daemon after an actual reload
```

The syntax highlighter expands packed language data on first use and caches
one immutable scanner template per language. The five-second cross-bundle
lease lets the new plugin take over card styles during reload. If it never
starts, the old bundle restores the host styles after the grace period.

See [implementation notes](implementation.md) for the API migration,
remaining compatibility code and verification boundaries.
