# paseo-inline-review

A [Paseo](https://paseo.sh) plugin for commenting on agent responses inline and sending the comments back as a review.

**Requires Paseo 0.22.3 or later on both the app and daemon.** The client uses
the 0.22.3 plugin SDK. Enable plugins on the daemon and allow the plugin in
each app where you want to use it.

Your messages appear in blue on the right, sized to fit their text. Sent
reviews start collapsed in a full-width blue row with the comment count
and send time. Expand a review to see each passage above your comment.
Choose **See what happened next** to read the first final answer in that
block, then **Back to review** to return. You can reopen a comment if
the plugin can still match it to one saved record. Reopening makes it
pending again. It won't send anything until you send the review.

Replies from the agent you’re chatting with keep the usual review controls. Messages
from other agents start collapsed in a violet row. In chat and **Resume**,
open **Agents** to see consecutive reports together, even when an empty
reply separates them. Select a sender to read the full message, copy it
or collapse it again.

On web and desktop, the chat can fold completion notices and successful
tool calls below **Agents** into a second row. Select the counts to see
Paseo’s original controls. You can close the row and reopen it without
losing the details you expanded. Failures, permission requests and work
in progress keep their usual controls. The native mobile apps keep
Paseo’s activity rows.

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
   button reads **Queue review** while the agent is busy. Every review
   uses the queue. An idle agent starts immediately and a busy agent finishes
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

## Pick up where you left off

Choose **Resume** at the bottom of the chat or **Read from my last message**
in the command center. The reader opens at the latest block. Each block
starts with a message you sent, including a review or a photo, and ends
just before your next message. Messages from other agents stay collapsed
inside the block. The reader skips tool output and reasoning.

Use the arrows at the top to move one block back or forward. Hold an
active arrow or choose **Reading options → Conversation index** to jump
to a question by date. The index starts with recent blocks. **Load earlier
questions** fetches short previews on demand. **Latest** takes you back
to your most recent message. New replies wait until you choose **Read
updates**, so you can keep your place. Use **Back to chat** to reply.

After you scroll into a reply and pause, the reader remembers your place.
Next time, choose **Continue reading from** to return to the paragraph,
even if you’ve since sent another message. The new message count covers
only the latest block. If that block has changed, **Since your last visit**
lets you jump to new answers, messages from other agents, errors, photos
and files. The photo count selects the first new shot, even in a gallery
you started earlier. The file count lists only the newly mentioned files.
Each device keeps up to 32 positions, scoped to the host and conversation.
Positions contain no message text.

Use **Reading options** in the top bar to find a passage or a file.

- Turn on **Results only** to keep your message, final answers and errors
  visible while skipping progress updates and messages from other agents.
  When Paseo repeats the same system notice in a row, you see only the
  last occurrence. If the last tool failed, the reader shows a warning
  without the command output. Hidden photos stay available through **View
  photos**. When the filter hides your paragraph, the reader moves to a
  nearby result. Turn it off to return to the original passage.
- For a reply with **Sections**, select a heading to open that section.
- Choose **Files and links** to browse the whole block, including hidden
  messages. Opening the list uses the text already loaded. Select a
  file to open it or a photo to browse the gallery. If several links
  point to the same file, expand the filename to choose a line range.
  The message icon beside a link takes you to its source. If another
  agent sent the link, the reader opens that agent’s message inside the
  group. Use **Show earlier messages** to read the preceding reports.
- Jump to a pending comment in **This block**, **Filtered out** or **Other blocks**.
  If the filter hides the reply, the reader switches back to the full
  block so you can see your note in context.

The reader reuses matching text already loaded by the chat and fetches
earlier blocks on demand. If the next search takes more than 2,400 events,
choose **Keep looking** to continue.

Double-tap a passage in an assistant reply to comment, or use the speech
bubble beside **Assistant** for the whole reply. The chat and reader share
saved comments. **Send** appears at the top when you have pending comments
and queues them all for this conversation, including those on earlier
replies. When some comments are out of view, tap the counts under the
toolbar to see which ones the filter hid and which belong to other blocks.
You can add comments to direct replies, including photos.

Save or cancel your draft before changing blocks. If the connection drops
while you type, choose **Retry** in the same reader. Your draft returns
if the prompt and reply still match. Save it before closing the reader or
switching conversations.

Use **Copy** beside the time on your message to copy the original text,
including Markdown. The button appears only when the message has text.
To copy a passage, choose **Select text** beside **Copy** on a reply.
The sheet shows the whole reply, including collapsed sections. Press and
hold a word, adjust the selection and choose **Copy** from the system menu.
Double-tapping in the chat still starts a comment.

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

- Tap a web address, a Markdown link or a file path in a reply. Examples
  include `src/main.ts:7`, `docs/report.md#L4-L8`, `~/report.html` and
  `file:///work/project/main.swift`. For paths with spaces, use a Markdown
  link, quotes or backticks. Reference links also work in lists and tables.
  Commands and fenced examples stay plain.
- Relative paths use the agent’s working directory. For a message from
  another agent on the same host, the sender’s directory is used and the
  file opens in your current workspace. Files from a different host stay
  unlinked in forwarded messages. Web addresses go through Paseo’s link
  handler. A `localhost` URL needs a service reachable from your device.
- Tap a folder such as `docs/` or `~/Library/Application Support`. The
  agent’s computer resolves `~`. **Files** reveals workspace folders by
  selecting a child without opening it, or the folder itself if it is empty.
  External folders and folders that would require changing the hidden-file
  setting open in a read-only **Folder** tab in the same Explorer.
- In **Folder**, search the current directory, show hidden items, go up a
  level or copy the full path. The list loads 100 items at a time. Select a
  file to preview or download it on your device. On a phone, reopen the
  sidebar to return to the folder.
- **View HTML** opens a complete HTML document or an `html` code block
  in an isolated frame. Open only content you trust. Inline scripts can
  run in the frame. The plugin grants no external network origins.
  Links to `.html` and `.htm` files open in the plugin viewer, including
  files in the workspace. A link to a specific line still uses the configured
  source viewer. Choose **Preview HTML** to render a complete file and
  **Show HTML source** to return to the code.
- In an HTML preview, tap a section link to jump within the page. For
  another file or a web page, check the destination below the preview
  and tap **Open link** or **Cancel**. Relative paths start in the HTML
  file’s directory or, for a reply, the agent’s working directory.
- Follow a workspace link to open the file at the referenced lines. Opening
  another line in the same file reuses its tab. The plugin viewer handles
  images, media, downloads and paths outside the workspace. It also supports
  Markdown previews and syntax highlighting. Open **…** to copy the full
  path or open the file on the agent’s computer. On touch tablets, PDFs,
  video and audio open in the current pane so you can use its full width.
- Open a `.pdf` link to read the document in Paseo. The viewer uses a local
  copy of up to 32 MiB on iOS and compact screens or 64 MiB on larger web
  and desktop screens. **Download** saves that copy without fetching it
  twice. The web viewer also recognizes PDFs by their contents when a
  link opens in the plugin preview. On Android, use the file tab’s menu
  to download the PDF.
- Play video and audio on the device you’re using. Compatible MP4, MOV
  and M4A files stream over the existing Paseo connection. You can seek
  without downloading the whole file. Playback depends on your device’s
  support for H.264, HEVC and AAC. Other media, including MP3, WAV and
  WebM, can play after loading up to 24 MiB into memory. Switching away
  from a playing panel on the web pauses it. Press play to resume.
- Choose **Download** to save the original, even if a preview is unavailable.
  On iPhone and iPad, choose **Save to Files** in the share sheet for files
  up to 32 MiB. Browsers can save up to 1 GiB with a file picker or 64 MiB
  without one. Direct transfers stop if the source changes while reading.
  For larger files and on Android, use **Download** in Paseo’s file tab.
  Open the file menu on a phone, press and hold the tab in the tablet app
  or right-click it on desktop. In a touch browser, narrow the window
  and open **…** beside the file in the tab list. Paseo’s transfer limits
  apply.
- Image previews support zoom and use up to 3 MiB on compact layouts or
  5 MiB on desktop. macOS daemons can generate smaller previews without
  changing the original. On hosts without thumbnail support, you can still
  open recovered attachments within the viewer limit.
- On the web and desktop, select **View gallery** next to a message with
  two or more attached images to browse them together. You can still open
  individual attachments in Paseo’s viewer.
- In chat and **Resume**, consecutive image-only messages in the same
  turn share a gallery even if a command between them fails. Text, messages
  from other agents, notices, permissions and cancellations separate
  galleries. In chat, active commands stay visible. Once they finish, the
  summary updates in place, even if the reply arrived first.
  In chat on iOS, web and desktop, the summary below the gallery shows
  how many calls failed. Tap it to see Paseo’s original controls. Even a
  single group of calls gets a summary if it contains an error. When the
  plugin cannot verify the rows, they stay visible.
  On compact screens, select **Load previews**
  to see the photos. Each comment stays with the selected image in its
  original message. A speech bubble marks photos with pending feedback.
- To compare screenshots, enlarge a photo and select **Pin to compare**.
  Choose a second photo, then switch between **A** and **B**. Zoom and
  pan carry over, within each image's bounds. The comment button applies
  to the photo on screen.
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
