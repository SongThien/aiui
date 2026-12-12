# AIUI — multimodal chat playground

A tiny ChatGPT-style web UI where you plug in **any OpenAI-compatible provider** and
**any MCP (Model Context Protocol) server**, then play with it in the browser.

AIUI runs directly on Node.js. FFmpeg provides the image previews.

| Path | What it is |
|---|---|
| [index.html](./index.html) | the whole DOM |
| [css/](./css/) | the theme, split into small modules: `tokens`, `base`, `shell`, `thread`, `composer`, `modal`, `canvas`, `notify`, `responsive` |
| [js/](./js/) | all chat logic, split into ES modules (see below) |
| [server.js](./server.js) | Node HTTP server, provider relay, and MCP host |

## Start and sign in

Install Node.js 18+ and make FFmpeg with WebP encoding available on `PATH`.
`AIUI_FFMPEG` can point to its executable. Run `npm ci`, then `node server.js` and open
`http://localhost:8007`. Set `AIUI_PASSWORD` before startup to keep the same
password across restarts. Otherwise the server prints a new random password at
startup. The default username is `admin` and `AIUI_USERNAME` overrides it.
Sign-in sessions are saved in the workspace and survive restarts. Opening the
app or using a tab extends the session. It expires after 48 hours of inactivity.

Every browser signed into the owner account sees the same chats, canvases,
settings, media and alarms. The server
owns the chat list. Browser-only chats from older versions are ignored.
The browser receives the latest 15 turns of each chat and lets you load earlier
turns in batches of 15. The server keeps the complete history for replay and export.
Persistent
workspace records live under `data/workspace`. `AIUI_DATA` changes the parent
directory, while `AIUI_PROVIDERS` and `AIUI_MCP` override the separate config files.

To enable the `guest` account, create `data/guest-account.json` (under
`AIUI_DATA` if configured) with a `password` string and restart AIUI. Guest
records are stored under `data/guest`. The guest provider is read-only and uses
`http://localhost:8112/v1` for model listing, chat completions and prompt token
counts. The server holds any provider key and disables MCP for the guest account.
When hosting with HTTPS, forward the original `Host` and set `AIUI_SECURE_COOKIE=1`.
Forward WebSocket upgrades for `/api/live-chats` through the same proxy.
`HOST` and `PORT` control the listen address and port.

In server mode, `canvas__render` uses a fresh headless Chromium session for
PNG and video captures. Install it with `npx playwright install chromium` or
set `AIUI_CHROMIUM_PATH` to an existing Chrome or Chromium executable. The
default viewport is 1024×768. A capture can run with no chat tab open and
does not reset the user's interactive preview. The renderer can load public
assets from supported CDNs, including jsDelivr and unpkg.

Chat saves send changed messages with a revision head. For model requests, the
browser sends the saved chat revision, the context operations and selected tool
names. The server builds prompts from saved chats and settings, resolves tool
schemas and image references, and uses the saved provider endpoint and key.
Title generation, background summaries and exact whole-prompt counts use that
same server-side replay. Providers without whole-prompt counting use a local
estimate so individual text snippets stay off the tokenizer connection.

---

## Layout & theme

The shell follows the llama.cpp WebUI conventions:

- **Collapsible sidebar** (Ctrl+B): *New chat*, *Search* (Ctrl+K), a *Chats*
  accordion, then *Models*, *MCP* and *Settings*. The footer shows the active
  provider with a status dot. Below `860px` the sidebar becomes an overlay
  drawer and starts closed. A fresh chat stays a **draft** — no id, no history
  entry — until the first message is sent, so empty "New chat" records never
  pile up; deleting the active chat hands over to a fresh draft, never to
  another chat.
- **Top bar pills**: the *model pill* opens a picker in the shape of the
  editor's model dropdown — a provider strip on top (switch providers in place;
  `+` adds one, the stack icon opens the Models modal), pinned models grouped
  first under a *Pinned* label (hover a row and hit the pushpin to pin or
  unpin), each row one line with the reasoning effort and context window on
  the right, search behind the strip's magnifier, and a *Manage models* entry
  at the foot. Each chat keeps its own provider and model. The pill
  itself carries a context-window badge. The *reasoning pill* sets the effort
  for this chat or inherits the provider default.
- **Settings sheet** shared by all chats, with General (theme, proxy, timeouts),
  Providers, Models (enable/disable per provider), Chat View (display toggles:
  compact thinking & tool calls, thinking markdown, message stats, turn stats,
  parallel tool calls, …), Parameters (full llama.cpp sampling set — temperature,
  top-k/p, min-p, dry, repeat, penalty last N, frequency/presence, seed,
  max tokens), Tools (per-tool checkboxes grouped by server), MCP,
  About.
- **Theme**: light / dark / *system* (follows `prefers-color-scheme` live).
  All colors are CSS custom properties in [css/tokens.css](./css/tokens.css);
  the accent is monochrome by default, like llama.cpp's.

---

## Why a server at all?

The server authenticates the owner, stores workspace data, schedules alarm checks,
relays provider requests and hosts MCP connections. Browser modules handle the
composer, live rendering and ordinary chat tool-loop coordination.
1. **CORS** — most providers don't allow cross-origin calls from a page. `/proxy/…`
   is a same-origin passthrough. Toggle *Route through local proxy* in Settings.
   - `https://api.openai.com/v1` → `/proxy/api.openai.com/v1/…`
   - `http://localhost:11434/v1` → `/proxy/http/localhost:11434/v1/…` (local Ollama / LM Studio)
   - The proxy imposes **no idle or total timeout** — a request streams for exactly
     as long as the provider keeps the connection open (slow prefill, long silent
     reasoning included). It is torn down only when the browser hangs up.
2. **stdio MCP servers** — a browser can't launch a process. The server speaks MCP
   (newline-delimited JSON-RPC over stdio, or streamable HTTP) and hands the tools to
   the page as plain JSON, which `js/mcp.js` advertises as native function calls.
   Each MCP request has a timeout (default 5 min; set *Tool timeout* per server in
   the add form, or `AIUI_MCP_TIMEOUT` in ms). A timed-out call is reported to the
   model as an error, and the connection is kept — a slow tool doesn't force a
   reconnect.

---

## Providers

Settings (bottom-left button) opens as **tabs** — *Providers*, *Generation*,
*MCP servers* — one per card, so nothing is stacked in one long scroll. The
**Providers** tab lists every saved endpoint — *use* (or the top-bar dropdown) switches,
*edit* opens it, *+ New provider* starts a blank one, *Delete* removes one. Adding and
editing happen in their own popup (**New provider** / **Editing “name”**): pick a preset,
give it a name, paste a key, **Save new provider** — that popup is provider-only; models
are fetched on the **Models sheet** (top-left stack icon) with its *Fetch models* button.
Provider settings are read from the server after sign-in.

Presets: OpenAI, Azure OpenAI, Groq, OpenRouter, DeepSeek, Mistral, xAI, Together,
GitHub Models, Ollama, LM Studio, Custom.

- Providers are saved in `providers.json`. The first sign-in can migrate a previously saved browser configuration when the server has no provider configuration.
- Each provider carries its own base URL, key, proxy toggle and model list, so you can
  flip between (say) a hosted vision model and a local Ollama without re-entering
  anything. The model dropdown in the top bar follows the active provider (models are
  decorated with the vision/audio/tool icon-font glyphs); a chat remembers the provider it was started with.
- Keys are stored in `providers.json` on the machine running `server.js` and only ever
  sent to the base URL you configured (or to the local proxy, which forwards them
  server-side). Treat that file like any dotfile containing credentials.
- **Capabilities are per model, not per provider, and are detected — not ticked.**
  On *Fetch models* (the **Models sheet** button) each model gets four flags —
  <code>image</code> vision /
  <code>mic</code> audio / <code>tools</code> tool calling / <code>lightbulb</code>
  thinking-echo (Remix Icon glyphs on the chips) — resolved in
  this order: the provider's own `/models` metadata when it has any (OpenRouter
  `architecture.modality`, Ollama `capabilities`, `supports_*` booleans,
  `supported_parameters`), otherwise the model name (gpt-4o, qwen-vl, whisper, …),
  otherwise the preset default. The lightbulb flag (send each round's reasoning back on the
  assistant message) defaults to **on** — providers that don't understand the field
  drop it silently. On the Models sheet each row shows where its flags stand:
  click a chip to override that one flag for that one model (dashed outline =
  *manual*), and type a number into the window field to pin the context length
  (blank = detected again). *Fetch models* re-reads the server but never drops
  those manual overrides. These flags control what the composer advertises and
  whether MCP tools are sent at all.
- Temperature, max tokens and a system prompt are global, not per-provider — they live
  on the **Generation** tab with their own *Save generation settings* button (the tab
  shows *Unsaved changes* until you press it).
- An older single-provider `localStorage` entry is migrated into one saved provider
  automatically on first load.

## Multimodal input

- 📎 attach **any file type** (button, drag-and-drop, or paste) — not just images:
  - **images** use a stored reference in the transcript. AIUI keeps the uploaded
    bytes and serves a WebP preview with a maximum edge of 640 px. Opening the
    image loads the original. The model receives a separate version sized to the
    target edge set when the image was stored, or the original if selected in Media settings.
  - **audio / video** → audio is sent as `input_audio` parts (browsers record
    WebM/Opus, while most providers only accept `wav`/`mp3`, so recordings work best
    against providers that take WebM). With **Send original video to models with
    native video input** enabled (the default), AIUI sends the original video
    as a `video_url` part to models marked for native video input. Otherwise,
    Vision models receive sampled frames (`image_url` parts, each capped at
    768 px). **Video frames per second** (Media tab, default
    4) sets the sampling density up to the first 10 minutes, and **Ask before
    sampling videos longer than** (default 30 s) confirms with you before a long
    video is turned into hundreds of image parts — every replayed turn pays for
    them. The video bytes stay playable in the thread and reach tools via
    `b64(…)`.
  - **PDFs** → rendered per the **PDF rendering** setting on the Media tab:
    - *Image* (default) — each page (up to 20) is rasterized with [pdf.js] and sent
      as `image_url` parts, so any vision model can read them.
    - *Text* — the text content is extracted and sent as a plain text part.
    - *File* — the raw PDF is sent as an OpenAI-style `file` part.
  - **text files** (`.txt`, `.md`, `.json`, source code…) → sent as text parts.
- 🎙 record audio right in the composer (the mic flips into a stop button while live).
- MCP tools can also return images, audio and resources; they're summarised inside the
  tool card in the assistant bubble and fed back to the model as text. When the model
  quotes one back into its answer — the markdown-image spelling its reference line
  suggests — the picture, sound or clip is displayed right in the reply: an inline
  `<audio>`/`<video>` player for audio and video, exactly like a quoted picture.
- The **Media** gallery lists stored parts, newest first. Tool cards, inline
  `aiui-media://` references and gallery tiles share compressed previews. Files
  are limited to 48 MB per part. Formats without a raster preview appear as
  links to the stored file.

The composer and attachment chips use the [Remix Icon] font (loaded from the jsDelivr
CDN) — no inline SVG anywhere. Math renders with [KaTeX] (also a CDN load, after the
app shell): `$$…$$` and `\[…\]` become centred display blocks, `$…$` and `\(…)`
go inline — the TeX is extracted before the markdown pass, so formulas never mangle
the formatting and formatting never mangles them. Currency stays text (`$5 and $10`
renders as-is: an inline formula's delimiters must hug non-space content), code
spans and fenced blocks never render math, and without network access the raw TeX
simply shows as plain text.

[pdf.js]: https://mozilla.github.io/pdf.js/
[Remix Icon]: https://remixicon.com/
[KaTeX]: https://katex.org/

## MCP servers

Settings → *MCP servers* → **+ New server**. The tab lists the saved servers (status dot,
*edit*, *remove*, enable toggle) and the form opens in its own popup, so the list is
never mixed up with the editor.

- **stdio (launch a command)** — e.g. command `npx`, args `-y @modelcontextprotocol/server-everything`.
  Environment variables one per line as `KEY=VALUE`.
- **streamable HTTP (remote URL)** — e.g. `https://host/mcp`, optional bearer token.
  The host speaks MCP protocol `2025-06-18`, sends `content-type: application/json`
  plus `mcp-protocol-version`/`mcp-session-id`, keeps the session id returned by the
  server, and negotiates the protocol version the server replies with. SSE replies are
  parsed frame by frame and matched on the JSON-RPC `id`, so servers that multiplex
  notifications on the same stream still work.

Config persists in `mcp.json` next to `server.js`. Servers connect lazily on first use;
the composer hint bar shows how many tools are live. Tool names are namespaced as
`servername__toolname` (OpenAI function-name rules; dots and other punctuation in tool
names are sanitised to `_`), and the model can chain several
tool rounds per answer (capped by **Tool rounds** on the Generation tab, default 8 —
when the cap is hit mid-answer the UI asks whether to grant another round of the same
size or stop; stopping ends the answer with a visible notice instead of dying silently).
When a round asks for **several tools at once**
(parallel tool calls), they run concurrently — all cards appear immediately in the
model's order and each fills in as its own call returns. Tool calls are not separate rows in the thread — each
turn is one assistant bubble that keeps the real calling order: the text the model
streamed, then each tool call as its own collapsed card (name + ok/err badge, opening
independently to show input arguments and output), then the answer text that followed it.
Nothing auto-expands. Collapsed blocks preview themselves inline — a Thinking block
shows the first line of that round's reasoning, a tool card shows its input arguments
(or the first line of the output when there is no input). If the model emits reasoning (`reasoning_content` / `reasoning`
deltas — DeepSeek R1, OpenRouter, Ollama think, vLLM), each tool round gets its own
collapsed **Thinking** block placed exactly where that round's reasoning happened —
thinking → text → tool cards → next round's thinking → … in true chronological order,
never squashed into one block at the top. Each block is collapsed by default (click to
expand, even mid-stream).

**Thinking is sent back to the model.** Every round's reasoning rides along on the
assistant message it belongs to, in the same field it arrived in (`reasoning_content`,
or `reasoning` for OpenRouter). This is what reasoning models expect mid-tool-loop:
DeepSeek answers HTTP 400 if a request carrying tools drops an earlier turn's
`reasoning_content`, and llama.cpp's `--reasoning-preserve` threads it back into the
template so the model can continue its own reasoning. Providers that don't know the
field ignore it. A model that chokes on it can be opted out per model: the 💡 (lightbulb) chip on the
model's row in the Models sheet (on by default, like the other chips). The context
manager counts reasoning toward the window, and its strip pass caps long traces just
like long answers.

The dot in the MCP list is grey while a server has only been saved (nothing tried yet),
green once it answers `initialize`, and red when the last attempt failed — hover the row
for the exact error (`Cannot reach MCP server at …: ECONNREFUSED`, an HTTP status, etc.).
Use **reconnect** after starting the remote process.

A working example is already registered in `mcp.json`: `tester` runs
`test/mcp-test-server.js` and exposes `echo_upper`/`echo_lower`. Delete it from the
Settings UI or edit `mcp.json` to start clean.

### The canvas

Each chat has one server-side canvas document with up to 40 rewind snapshots
and 50 pinned versions. The pane and the built-in `canvas__*` tools use the
same record. Deleting the chat also deletes its canvas.
Every document also has a **type** — `html` (default), `svg`, `xml`,
`markdown`, `mermaid`, `code` or `plaintext` — kept beside the content and picked
from the canvas pane's dropdown. The type says how the document is *interpreted*, by the
preview and by `canvas__render` alike: html/svg run as-is, markdown renders
through the same renderer the chat uses, mermaid draws the diagram (the library
loads from a CDN in the parent page — sandboxed iframes report a 0×0 viewport,
which collapses mermaid's text measurement — and the finished SVG is inlined
into the frame as static markup), and code/xml/plaintext show as escaped
text. The model gets eight tools:

| Tool | What it does |
|---|---|
| `canvas__search` | grep the document: every line containing `q`, with line numbers (`ignoreCase`, `context`, `limit`) |
| `canvas__read` | read the document — whole thing verbatim, or a 1-based `from`/`to` line slice (numbered, so the output can be quoted straight back) |
| `canvas__create` | replace the whole document (whatever matches the canvas type: HTML fragment, `<svg>`, markdown, mermaid source, code…) |
| `canvas__edit` | surgical in-place edit: literal text replacement (`find`/`replace`/`all`), optionally narrowed to a `from`/`to` line range so identical text elsewhere is left alone |
| `canvas__clear` | empty the document (and reset its type to html) |
| `canvas__render` | capture a PNG or record a playable video clip (`durationMs`/`fps`), with optional `width`/`height`/`captureAfterMs`/`type` and per-render `vars`/`script` |
| `canvas__list_versions` | list pinned versions and their IDs without changing the canvas |
| `canvas__pin_version` | commit the document as it stands: a labelled copy in the chat's canvas record (no `label` lists what is pinned) |
| `canvas__restore_version` | check a pin out — the document becomes that copy again (no `id` lists the pins, `id:"newest"` takes the latest) |

Neither `q` nor `find` is a regex — both are matched as plain text, and a
replacement is inserted literally (a `$&` in it does not mean "the match"). A
`from`/`to` range on `edit` only restricts **where `find` is searched**; the
replacement itself is still text, and everything outside the range is untouched.
`read` with no arguments returns the document exactly as stored, so a round-trip
is byte-for-byte.

Pass `durationMs` to record a silent video clip. For example,
`{"durationMs": 5000, "captureAfterMs": 500, "fps": 10}` waits half a second and
then records for five seconds. The clip is attached to the tool card as MP4
or WebM, depending on browser support. A fresh recording runs in a preview
frame. Use `force_restart: false` to record from the open live pane when it
shows the same canvas. Recording needs an open browser. The duration is
clamped to 250–60000 ms and the target frame rate to 4–20 fps. The clip’s
longest edge is capped at 1280 px, with its aspect ratio preserved.

`render` rasterizes **in the browser** (the page is the render engine): the
document first runs once in a throwaway sandboxed iframe, so **scripts execute** —
a game's `<canvas>`, a D3 chart, anything animated — and the DOM at capture time is
snapshotted and wrapped in an SVG `foreignObject`. Set `captureAfterMs` to 3000 to
capture after a three-second delay. The default is 1200 ms and values are clamped
to 0–60000 ms. The timer starts when the live pane is requested, when a fresh
page loads (with a three-second fallback for slow loads), or when an `after_load`
script finishes. The PNG samples CSS animations and transitions at capture time,
including animations that loop indefinitely. Static PNGs may skip the delay.
Existing calls can still pass `settleMs`. Pass `type` (`"auto"`, `"svg"`, `"html"`) to override how the
document is treated — **the default is the canvas's stored type** (set from the
canvas pane; markdown/mermaid/code/xml/plaintext documents are turned into the
same HTML the preview runs before rasterizing), and `auto` detects an `<svg>`
root and treats it as SVG; override when that guess is wrong (a script that
writes the real markup, HTML with a stray `<svg>` in a comment). The type is a hint for the render path, not
a parser choice: a document rendered as SVG is still parsed leniently if the
strict SVG image load fails. A static SVG is loaded directly as an image, and
that load is a **strict XML parse** — comments containing `--` (e.g.
`<!-- ---------- eyes ---------- -->`) are legal in HTML but not in XML, so a
document that previews fine can still fail to rasterize. The render repairs that
automatically: a failed image load is retried with comments stripped (comments
draw nothing), then re-parsed through the same lenient HTML path the preview
uses, before giving up with `Canvas render failed: …`. Because an SVG image cannot load bitmaps — not even `data:` URLs — the
`<canvas>`/`<video>` pixels are grabbed in the snapshot and composited onto the
raster afterwards, so JS-drawn content really reaches the model. A page script
that throws, or a document that never settles, comes back as a tool error
(`Canvas render failed: …`) instead of a blank image. What still can't be
captured: images/fonts fetched from the network, and nested iframes (shown as an
empty box) — so self-contained content renders most faithfully. The PNG is shown
inside the tool card and — when the
model is vision-capable — attached to the tool result as an `image_url` part so the
model can visually inspect its own work. Non-vision models get the text summary
only. (Note: a provider must accept image parts inside tool messages for this;
most vision-capable OpenAI-compatible endpoints do.)

**A render can be given data.** `canvas__render` takes `vars` (a JSON object) and
`script` (JavaScript), for that render only: `vars` arrives as `window.canvasVars`
(deep-frozen), as `window.canvasArgs` — the name a React/Vue/Svelte example calls
its props, args or setup data — and as a bare global per key, so one HTML template
can be rendered with different data; `script` runs at global scope *before* the
document's own scripts, to set up, seed a game, or drive an animation to the state
worth looking at, and can call `canvasDefine(name, value)` to publish a global.
The injected values and script apply to the capture only in server mode. In
browser-only mode, the pane also previews the injected page until its next
rebuild. Script errors appear in the capture's console output.
Caps: 16 KB of `vars`, 64 KB of `script`.

**Pinned versions are the canvas's commits.** `canvas__pin_version` copies the live
document aside under its own id, labeled and filed with the model turn that
pinned it. `canvas__restore_version` writes the copy back and the pane follows it. A pin belongs
to the turn that made it: a rewind that unwinds that turn (deleting, editing or
regenerating it) drops the pins made at that turn and after it, exactly like the
turns themselves, and deleting the chat deletes them — a canvas's history is never
ahead of the transcript's. A pin whose turn never touched the canvas has nothing to
rewind, so it stays; checking a pin out never consumes it.

The canvas entry appears in Settings → *MCP servers* as a built-in tool group.

You can also **preview and edit that document by hand** — and start it yourself,
before the model ever touches it. The page shows the canvas as a side panel on
the right (window ≥ 1100 px, open by default even when empty) or as a
full-screen sheet opened from a ▤ button in the composer (narrower windows).
**Closing it is a choice that sticks:** once you hide the panel, nothing the
model does reopens it — a create or edit while it is shut just puts a dot on the ▤
button, and the panel re-reads and redraws the document when you open it again
(your choice is remembered across reloads).
The
preview is a sandboxed iframe on an opaque origin where **scripts run** — inline
and external JS work, so an HTML game or animation behaves like a real page —
while `form-action 'none'` and a `connect-src` that allows only `data:`/`blob:`
keep that document from talking to the app's own API or the internet: images,
media, styles, fonts and scripts load from anywhere, a script may `fetch` the
`data:` URL a stored reference was inlined into (and any object URL it makes
from it), but the document's own `fetch`/XHR/WebSocket calls to real hosts
are blocked until you tick **Allow canvas network access** in Settings →
*Display* (CORS still applies to those calls — the frame's origin is `null`).
A reference a tool handed the model — `aiui-media://<id>` — is resolved from the
browser's media store whenever the document is painted: the bytes go in as a
`data:` URL, because an opaque-origin frame cannot load this app's `blob:` URLs
and its CSP refuses our scheme. Every spelling a document can use is covered —
`src`/`href`/`poster`, `url()` in CSS, a `data-*` attribute holding the
reference, and an inline handler or `<script>` that swaps it in when a network
image fails (`onerror="this.src='aiui-media://…'"`). Prose that merely mentions
a reference is left as text. So a canvas shows the same stored
picture — and plays the same clip — as the thread, in both the preview and the
raster `canvas__render` produces; a reference whose record has been pruned says
so instead of showing a broken image.
The pane repaints only when something that affects the picture actually
changes — the document, its type, the preview engine or that network setting:
Sending a message or regenerating back to an unchanged canvas keeps the
running frame. In server mode, `canvas__render` captures its own copy of the
saved document. The pane header has a **type dropdown** (html/svg/xml/
markdown/mermaid/code/plaintext) that sets how the document is interpreted —
stored with the chat, shared with `canvas__render`, and hidden while you edit.
The **preview engine** lives in Settings → *Generation*: **Live** (the default,
the iframe above) and **Image**, which rasterizes
the document through the exact same pipeline `canvas__render` uses — the strict
SVG image path with its automatic repair — so you can see the document the way
the model sees it, including any parse asymmetry the lenient iframe hides
(scripts never run in Image mode). The choice is remembered across reloads. **Edit** switches to a code view (Ctrl/Cmd+Enter or
Ctrl/Cmd+S — or *Apply* — writes it back, *Revert* discards) — on an empty canvas
that's how you initialize the document. The editor keeps you out of the mouse:
**Enter** repeats the current line's indentation (and steps one level deeper
after `{` or an opening tag; a closing tag right after the caret gets its own
line), **Tab**/**Shift+Tab** indent or outdent every line the selection touches.
Applying an edit writes the same document the model can read with canvas__read. Consecutive edits share one user turn, showing their combined diff; deleting it restores the document from before the first edit. A later chat message starts a new sequence. Model creates/edits/clears refresh the panel live **when it is open** — and
while a `canvas__create` is still being streamed, the panel previews the half-written
document about once a second (the header reads *model writing…*), then snaps to the
real document the moment the call lands. Stop or a failed create re-reads the stored
copy, so you never keep a preview of something that was never written.
The server applies edits, rewinds and pins. The browser still executes and captures the live preview.

---

## Alarms

Open **Alarms** in the sidebar. A **reminder** posts a message to a chat at a
chosen time. A **tool monitor** runs an MCP tool on a schedule and posts its
output when a condition matches. Both appear in the same list with their next
run and controls to edit, pause, run immediately, or delete them.

For a reminder, enter the message, pick a delay or a date and time, and add a
repeat interval if needed. The current chat is the default destination when
one is available. Reminders post directly to the chat.

For a monitor, choose the MCP server and tool, fill in the tool's arguments,
and choose the schedule and condition. Advanced arguments accept a JSON object.
The delivery can also ask the model to act on the output. An optional message
can include `{name}`, `{server}`, `{tool}`, `{condition}`, `{value}`, `{time}`,
and `{output}`.

**Preview condition** calls the selected MCP tool and reports its output and
whether it matches. Preview leaves delivery, the schedule, and the fire count
alone. **Run now** performs a real run and delivers any matching result.

Conditions include `always`, `never`, `changed`, case-insensitive `contains`,
`not_contains`, and `regex`, whole-output `eq` and `ne`, and numeric comparisons
`gt`, `lt`, `gte`, and `lte` against the first number in the output. The fire
limit counts deliveries. A condition evaluation error is shown on the alarm.

The model can create reminders with `alarm__create_reminder` and monitors with
`alarm__create`. For example, the following arguments schedule a one-time
reminder in the current chat.

```json
{
  "message": "Đứng dậy và uống nước",
  "schedule": { "start_after": "30m" }
}
```

Durations accept strings such as `"45s"`, `"10m"`, `"2h 30m"`, and `"1d"`, or
numbers in seconds. A monitor's `schedule.start_after` sets the first check time
and `schedule.interval` sets how often it checks after that. Its `action.tool`
uses the MCP name shown in the tool list, such as `build__status`, and
`action.args` supplies the tool's input. Use `alarm__preview` to check a monitor
and `alarm__run` for a real run. `alarm__list`, `alarm__update`, `alarm__pause`,
and `alarm__remove` manage either type. `alarm__servers` lists tools a monitor
can use.

In a server workspace, scheduled alarms run while the server is up, including
when browsers are closed. In legacy local mode, a browser tab runs the checks.
The Alarms toggle pauses scheduled runs.

---

## Compaction modes

Choose **Compaction mode** in Settings. The default, **Background summaries**,
uses the existing background summary requests and cached notes.

**Submit answer** requires a tool-capable model. The model puts the final
Markdown in the built-in submit_answer tool and puts its handoff in turn_summary.

In Settings → TTS, add a provider with the full speech endpoint (for example,
`http://127.0.0.1:8000/v1/audio/speech`) and any key it requires. Fetch models & voices
loads the available IDs. You can also enter them manually. In Settings → Agent,
select a provider and voice. Test voice checks the connection. When TTS is enabled,
`submit_answer.speech` supplies the text to read aloud. Enable Require speech to
make that field mandatory for this agent. Use the speaker button on a reply to
play it again or start playback when the browser blocks autoplay.
The thread displays the answer as a normal assistant message. If the model
ends without submitting, AIUI adds a hidden system_request tool reply and
gives it up to two chances to finish. **Continue** replays the saved work with
the normal tools available and accepts a plain-text answer. When a running turn crosses the
compaction threshold, AIUI summarizes its older tool rounds and continues
with the summary and the freshest results that fit. Later turns can reuse the
handoff note from the final submission.

**Strip only** makes no summary requests. Compacted tool turns replay the
user prompt, a list of distinct tool names, and the final answer. The two
most recent completed tool turns keep their calls and results.

## Editing a turn

Each message has actions in its header. A **user** turn offers **Edit**: the bubble turns
into a textarea, and *Save & re-run* rewinds the chat to that point, replaces the text and
asks the model again — so a typo or a reworded question does not need a new turn on top.
Clearing the textarea and saving deletes the turn and everything after it. An **assistant**
turn keeps **Regenerate**, which re-answers the turn above it. `Ctrl+Enter` saves the
editor, `Esc` closes it.

The **newest assistant turn** carries **Continue** as well, the arrow icon that replaced
the old `/continue` command. AIUI replays the saved context and appends the response and
any new tool rounds to the same assistant message. It is hidden while a reply streams (the newest
message is the one being written, so there is nothing to resume), and it is absent on
canvas-only turns, which were never a request to the model. When a run stops at the
tool-round limit, the note inside that message carries the same control as
**Continue N more**: one press grants a fresh budget of rounds instead of a restart.

---

## Phone & tablet

Below `860px` the layout reflows for touch instead of shrinking the desktop one:

- The sidebar becomes an overlay drawer (☰ *Menu* in the top bar, tap the scrim
  to dismiss); it starts closed so the thread gets the whole width.
- The top bar stays a single row — menu / title / clear, then the model and
  reasoning pills (their popovers go full-width on small screens).
- The composer stacks: the textarea takes a full row, the round buttons sit under it.
- Every text control is `16px`, because iOS Safari zooms the page when a smaller
  input is focused.
- Hover-only affordances (message actions, copy buttons, chat delete) are always
  visible under `@media (hover: none)`, and small controls get `touch-action: manipulation`
  so the double-tap zoom delay doesn't make them feel laggy.
- The settings sheet and the canvas sheet go full-screen, with `env(safe-area-inset-*)`
  padding so nothing hides under a notch or home indicator.
- On-screen keyboard: `interactive-widget=resizes-content` lets Chrome/Android shrink
  the layout viewport; elsewhere `js/main.js` measures `visualViewport` and publishes
  the gap as `--kb`, which the app height, canvas sheet and settings modal subtract.
- **Answers survive a lock screen or an app switch.** Browsers tear a page's
  sockets down when the phone locks, which used to stop the reply mid-word until
  you came back. A streaming request now carries a run id, and the proxy tees the
  provider stream into a replay buffer: the generation keeps going server-side
  while nobody is watching, and the page catches up over `GET /api/resume/<id>`
  when it wakes — the reply is simply there, continued from where the socket
  broke. Runs are memory-capped (12 MB) and swept after 15 minutes; the Stop
  button kills both sides (`POST /api/resume/<id>/stop`), and nothing changes
  for providers called directly (no proxy → no buffer → the usual retry).

---

## Streaming & Stop

- While a reply is in flight you always know the app is waiting: the assistant bubble
  shows the animated typing dots **from the moment it mounts** (so they cover the gap
  before the first token arrives, and again after each tool round), and the ■ *Stop*
  button pulses. The dots clear the instant a tool round starts or the answer ends.
- **The token meter counts the reply as it streams.** While a round is in flight the
  composer meter shows that round's measured prompt cost plus what the model has
  generated so far — answer text, thinking and the tool-call JSON being written —
  refreshed roughly every 250 ms and marked "growing with the tokens of the reply now
  streaming" in its tooltip. The generated part is a local characters-per-token guess
  on purpose: no tokenize call rides the stream, so counting never competes with the
  generation for the server.
- **Tool calls appear as they are named.** The card mounts the moment the model starts
  writing the arguments, and its *input* block grows as the JSON streams in (refreshed
  roughly every 150 ms), so you can watch what it is about to do before it does it. The
  result replaces the `running…` placeholder when the call returns.
- **Stop really stops the request.** The browser aborts its own fetch, and `server.js`
  watches the response socket: when the client disappears it aborts the upstream
  provider call too (measured a few milliseconds), so the model stops generating
  instead of streaming into a dead connection.
- **A provider that dies mid-answer is retried.** A local llama.cpp restarting,
  sleeping or crashing kills the stream; the connection error (or the proxy's 502/503/504)
  is recognised as a drop, whatever the round had streamed so far — partial text,
  thinking, half-mounted tool cards — is rolled back, and the round is re-sent whole
  after **5 s**, up to **3 retries** (a sticky notice counts them down). Errors the model
  itself produced (4xx) are not drops and fail immediately; ■ *Stop* interrupts the
  wait too. The proxy side is fixed as well: a provider that closes its socket
  mid-chunked-response no longer leaves the browser hanging on a half-alive stream —
  `server.js` destroys the client connection the moment the upstream ends prematurely,
  which is what makes the retry fire at all.

---

## Nothing goes silent

Anything you would otherwise have to notice by accident gets a **sticky notice**: a card
pinned under the top bar that stays until you dismiss it (✕) or until the thing it was
worried about resolves itself. The transient toasts at the bottom are kept for routine
chatter ("saved", "copied", "reconnected") — they fade, so they were never a safe place
to report a failure.

`notify()` / `dismiss()` live in `js/util.js`; the cards mount into `#notices`
(`index.html`), centred under the header — the strip measures the top bar's actual
bottom edge each time a notice is shown (and whenever the header reflows), so it never
lands on top of the two-row phone header.

Six kinds, each with its own colour and Remix glyph: `err` (red), `warn` (amber),
`retry` (accent, icon spins while it waits), `wait` (accent, clock), `ok` (green),
`info`. Every call can carry a stable `id`, and that is what keeps the surface honest:

- **one card per problem, updated in place** — a retry countdown rewrites the same card
  every second (`Retrying in 4s… 3s…`) instead of stacking five copies of it;
- **a resolved problem clears itself** — a successful turn dismisses the retry card, a
  reconnected MCP server clears its own, a canvas that loads again clears the load error;
- **a problem that changes shape replaces itself** — when the third retry fails, the
  spinning *Provider dropped mid-turn* card becomes a red *Turn failed* card in place;
- at most **4 cards** are on screen, so a broken loop can't bury the page.

What raises one now: a failed turn, a dropped-connection retry, the tool-round limit
(both "waiting for you — pick Continue or Stop" and "limit reached"), the MCP host or a
single MCP server being down, providers failing to load or save, chat history that no
longer fits in `localStorage`, compaction that failed (so the oversized request about to
be refused is visible), canvas load/save/revert/type failures, attachments that failed to
convert or were too large or truncated, the microphone being blocked or unavailable,
*Fetch models* failing, and any of the boot-time loads that used to be swallowed.

---

## Context manager

Every model has a context window, and the app now knows yours and defends it before the
provider does. `js/context.js` counts the size of the request about to be sent — **exactly
when the provider can count tokens itself** — and, when it is getting large, trims it —
first cheaply, then by compacting the oldest turns into a summary.

**How big is the window?** Resolved per model, in this order:

1. a value you **pinned** on the Models sheet (the window field on the model's row);
2. the provider's own model metadata (`n_ctx`, `context_length`, `context_window`, …),
   searched two levels deep — llama.cpp reports `n_ctx` inside `meta.meta`;
3. for llama.cpp, `GET /props` (`n_ctx`), fetched when you press *Fetch models*;
4. a name heuristic (`-128k`, `-1m`, or a table by family);
5. otherwise nothing is assumed and the meter stays quiet.

The detected number is saved with the provider (`ctx` / `ctxSrc` in `providers.json`),
shown as a `▤ 131k` badge next to the model; blanking the pin field (or fetching
again) re-runs the probe.

**The meter** in the composer reads `12 messages · 4.2k/131k (3%) · 1 trimmed` — it turns
amber near the limit and red past it. It counts the system prompt, the whole transcript,
attachments (~1000 tokens each) and the tool schemas, because those are part of the request.
While a reply streams it counts toward the total, growing with the tokens being generated.
A small wheel in front of the count fills with the same share of the window: hovering the
meter shows the tooltip, clicking it opens the full breakdown — window, usable budget,
count mode, prefix reuse — with a *Compact now* button inside.

**Exact counting.** When the provider has a tokenizer of its own, the app uses it instead
of guessing — but **only after you have actually sent something to that model**: counting
requests name the model, and a llama.cpp-style server loads any model it is asked to
tokenize, so a count fired on page load (or on a model switch) would preload a model you
may be about to switch away from — and block the server on that load exactly when you
are swapping models. Loading the app, switching chats, changing models or editing the
composer therefore never fires a counting request; the meter runs on cached counts and
the character estimate until the first real send arms counting for that provider+model
(the arm covers the exact count of the very request being sent, so `user sends → count →
stream` still lands the true number before the first token). When armed:

- llama.cpp answers `POST /v1/chat/completions/input_tokens` with the exact cost of the
  very request about to be sent — chat-template framing, tool schemas and image tiles
  included. The meter, the strip passes and the compaction thresholds all run on that
  number, so what you see is what the server will tokenize.
- llama.cpp `/tokenize`, vLLM `/tokenize` and Ollama `/api/tokenize` count one string at
  a time; every text piece of the request is counted exactly through an LRU cache, and
  only the small per-message framing constants remain estimated (calibration absorbs
  them). Providers with none of these endpoints keep the character estimate below.

Endpoints are probed once per provider+model (both at the OpenAI base and at the server
root, through the same local proxy) and retried every few minutes, so a restarted server
is picked up without a reload. The meter's tooltip says which mode is in effect.

**Budget:** `window − reserve − margin`, where `reserve` is your max-tokens setting (or 15%
of the window) so the answer still fits, and `margin` is 3% for estimation error.

**Strip first** (mechanical, no model call, oldest first):

- images/attachments, keeping the two most recent;
- tool results, capped at 1200 → 600 → 200 characters;
- long assistant answers, capped at 1200 → 400 characters (their reasoning traces
  too, when they are sent back).

**Then compact** if it is still over: the oldest turns are rendered as a transcript, sent
to the model once, and replaced by a short summary injected as a system note. Auto-compact
(when enabled) fires **proactively** once the request passes the *Compact at* threshold —
typically mid-run, while tool output is still landing — instead of waiting for the provider
to reject the request. The last four user turns are kept. A fold leaves the **freshest tool
rounds** of the live turn verbatim: one (just the newest tool result) by default, more with
*Fold keeps raw* — raise it and the model keeps reading its own recent tool work
word-for-word, while compaction reaches deeper into the older turns to reach the allowance.
A provider refusal fits at one, whatever is set.
Every fold decision is sized by the **provider's own count** of the would-be request (a
cheap tokenize call, cached by shape), never by the characters-per-token guess — a guess
that can read half the real request, leaving the chat parked well above the allowance it
just claimed. A summary that comes back as long as the work it replaces is discarded: the
rounds stay raw, because a fold must actually shrink the request.
Compacted turns stay in the chat
but render dimmed behind a divider with the timestamp, a *Clear summary* button (resends
the full history) and a *Compact now* button for doing it on purpose. The token meter in
the composer is also clickable once usage passes the threshold — it compacts mid-run, with
a message when there is nothing old enough left to summarise. The meter's tooltip also
reports prefill reuse: how many of the request's messages still match the previous send
(the prefix a server can keep in its KV cache), so a full re-read — a rewritten first
turn — is visible in the UI, not only in the server's log. *Auto-compact*, the
*Compact at* threshold and *Fold keeps raw* live in Settings → Generation.

**Forced compaction.** A manual *Compact now* (or the overflow retry) degrades
gracefully: instead of refusing when fewer than four turns exist, it keeps as little as
the single newest turn and summarises everything before it. The press is **not** a deeper
fold: the depth follows the measurement (the *Compact keeps* allowance and the post-fold
request), so a press on a chat that already fits folds nothing at all, and a press on a
chat that is over leaves exactly what a proactive auto-compact would leave. What a press
adds is that the target is the smaller of the allowance and the hard limit, and each fold
reports itself with a toast.

The one entry point that folds deeper on principle is a **refusal**: a provider that
answers `context length exceeded`, and the guard that finds the measured request over the
hard limit after auto-compact. A refusal proves the token estimate read low, so those
fold the live turn down to its freshest tool result and the automatic retry is guaranteed
to shrink.

**Intra-turn compaction.** A single tool-heavy turn can fill the whole window on its
own — hundreds of shell output rounds behind one user message, with no older turn to
summarise. When turn-level compaction has nothing left to take, compaction falls
through to the current turn: the earlier rounds of the newest assistant message are
rendered as a transcript, summarised once, and replaced in the *outgoing request* by a
short note (`Earlier tool work in this turn was compacted`). The chat itself keeps every
round; the thread shows a dim *N earlier tool rounds compacted into a summary* line, and
the newest rounds are always replayed in full so the model still sees its freshest tool
results. How many of those newest rounds survive is measurement-driven for every entry
point: it starts at the freshest two and is driven down to the single freshest tool
result as far as the target demands — a press of *Compact* keeps no less than an
auto-compact on the same chat, and only a provider refusal floors it straight away.

**Always-reachable button.** The composer's hint bar has a *Compact* button that is
never gated on a token estimate or a turn count — the estimate can run low, so the
button is always visible. It is only disabled while a compact is in flight or the
chat is completely empty.

**Calibration.** For providers with no tokenizer endpoint, character-count estimates run
hot or cold per model. After each real request the app compares its estimate with the
provider's reported prompt tokens and keeps a running correction factor (clamped to
0.5–3×, smoothed 35% per request). The meter, thresholds and compaction decisions all use
the corrected numbers, so the indicator tracks the server's own accounting instead of
lagging behind it. The factor shows in the meter's tooltip when it is not 1.

**Nothing left to give.** If, after stripping and compaction, the request still cannot
fit, the app fails loudly with the real numbers (~needed vs. available, and by how much
it is over) instead of sending a request the server is guaranteed to refuse — turn
planning can then trim files, drop attachments or start a fresh chat. If a provider
still rejects the request anyway (`context length exceeded`), the app compacts hard
and retries automatically.

---

## Testing without a real key

Run `npm test` with FFmpeg and Playwright Chromium installed. The suite starts
temporary AIUI servers and a mock provider. `test/workspace.test.mjs` covers the
authenticated workspace. The legacy browser fixtures run with
`AIUI_LEGACY_LOCAL=1`, which binds to loopback and uses browser storage.

## Notes & limits
- The proxy forwards `authorization`, `content-type` and `accept` after sign-in. Keep this owner workspace on a trusted network or behind an HTTPS reverse proxy.
- Non-streaming providers are handled: if the response comes back as a single JSON body,
  it's used as-is.
