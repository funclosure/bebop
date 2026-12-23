# Bebop: spec

What the hub and its app do and promise today. For setup, settings and daily use, read `README.md`. For what changed when, read `docs/CHANGELOG.md`. Where this text and the code disagree, the code is right: fix the text in the same change.

## Shape

```
PWA (phone, browser) ──HTTPS via tailscale serve──▶ hub (Bun, SQLite) ◀──localhost + bearer token── engine adapter
                     ◀──SSE + Web Push─────────────                                                 (channel/: Claude Code)
```

- One user, one agent (the "companion"), one hub. An adapter connects the agent's engine; the hub knows nothing about it.
- `hub/`: a `Bun.serve` server on 127.0.0.1 only, port `HUB_PORT` (8787). The operator exposes it with `tailscale serve`.
- `web/`: the PWA. Plain ES modules and CSS, no build step.
- `channel/`: the Claude Code adapter, the watcher, the health check and `bebop tell`.
- `data/` (gitignored, `HUB_DATA_DIR`): the database, files, keys, tools and backups.
- Settings are environment variables: see `README.md`, Environment.
- Words: the screen says "topic", the API says "thread". A thread id is a string of at most 200 characters; null is the main chat. "All" shows every thread.

## Auth and lock

**User side** (`/`, `/api/*`, `/files/*`).

- `tailscale serve` adds `Tailscale-User-Login`. Only logins in `HUB_ALLOWED_LOGINS` get in; others get 403.
- With `HUB_ALLOWED_LOGINS` unset the hub is in dev mode and logs a warning. It then takes only plain requests to localhost: no login header, a localhost `Host`, and no proxy header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `CF-Connecting-IP`, `Tailscale-Funnel-Request`).
- **Own page** (`hub/origin.ts`): every user request that isn't GET or HEAD must come from the app's own page, because a browser adds the owner's login to a request any website makes. It passes with `Sec-Fetch-Site: same-origin`, or an `Origin` equal to the app's (one of `HUB_PUBLIC_ORIGIN`, or `Host` / `X-Forwarded-Host` with `X-Forwarded-Proto`; either scheme when none is named), or no `Origin` at all unless `Sec-Fetch-Site` names another site (curl, scripts). Anything else is 403 `other_site`, logged once per site. That includes `Origin: null` and a tool on another port of the same host. Never send `Referrer-Policy: no-referrer` with the page: it makes browsers send `Origin: null`.
- **Action header:** routes marked **action** in the table also need `X-Hub-Action: 1`, and a JSON content type where they take a body. The hub answers no CORS preflight, so another site can't send it.

**Agent side** (`/agent/*`): `Authorization: Bearer <data/agent.token>` (made on the first run, mode 0600). **Peers** (`/peer/*`): a project's peer token. Both refuse any request that carries a Tailscale login. "Comes from localhost" is no check, since `tailscale serve` also connects from localhost. No token opens another side's routes.

**Passkey lock** (`hub/lock.ts`), a second layer on the user side:

- Off until the first passkey is registered (WebAuthn with user verification). Then `/files/*` and `/api/*`, except `/api/auth/*`, need an unlocked session: 401 `locked` otherwise. The app's own static files don't.
- The session is the cookie `hub_session` (HttpOnly, Secure, SameSite=Strict). It ends after 5 minutes without a request while no event stream is open, and after 30 days at most.
- **Step-up:** an assertion from the last 2 minutes. Needed to answer an approval, add, rename or remove a passkey, and open or share a terminal. Without it: 403 `stepup required` (terminals: `stepup`).
- A challenge lasts 5 minutes and works once. The relying party is the host name the app is opened on, without the port. So each hub has its own random user handle: two hubs on one host don't replace each other's passkey.
- Rename: 1–60 characters. Remove: the only passkey is refused (409 `last_passkey`), so the app can't turn the lock off. `bun scripts/passkeys.ts list | remove <id> | off` on the hub machine can. Removing one ends its device's notifications, and those of devices the hub can't tell; a device in use signs up again when the app opens.
- Removing a passkey ends its sessions and its devices' notifications. The answer says `locked: true` when the asking app was unlocked with it. The passkey itself stays in the device's password manager.
- When a session ends, every event stream opened with it closes, in every tab. Once a minute the hub also closes streams whose session is gone or that opened before the lock was on.

## Data

SQLite, `data/hub.sqlite` (WAL, waits up to 1 s for a lock). The tables are in `hub/db.ts`, `hub/lock.ts` and `hub/shells.ts`. The main one is `messages`: `id, ts, sender, source, source_project, thread, kind, body (JSON), reply_to, login, client_id (unique), delivered_at, edited_at`. `pane_actions` keeps everything sent to a session.

`sender` is `user`, `agent`, `peer` (a session's note) or `clock` (a timer). A database from before the last two is rebuilt once at start, after a copy to `hub.sqlite.before-notes`; if the counts differ afterwards the hub rolls back and doesn't start.

**Message kinds and bodies**

| Kind | Body |
|---|---|
| `text` | `{text, files?, dictation?: {file, refined}, tool?: {id, instance, ref, link?}}`, Markdown |
| `voice` | `{files: [id], duration, transcript, transcript_cues?: [{at, text}], transcript_status: pending \| done \| timeout \| failed \| off}` |
| `progress` | `{text, done}`, changed in place |
| `question` | `{questions: [{id, prompt, header?, multi?, options: [{label, description?, recommended?, image?: fileId}]}], answered?, resolved?}` |
| `approval` | `{prompt, detail?, options?, answered?, answered_note?, resolved?}`; options default to Approve, Not yet, Change |
| `answer` | `{to, answers: {<question id>: string[] \| {other: string}}}`; for an approval the id is `approval`; or `{to, dismissed: true}` |
| `reaction` | `{to, emoji}`; shown on its target, never as a message |
| `peer` | `{text, files?, session?}` |
| `timer` | `{text, timer, due, fires, repeat?, key?, late?}`, or a change: `{change, was, by, skipped?}` with the new `due` |

**A message as the API gives it:** `id, ts, sender, source, thread, kind, body, reply_to, reply_preview: {id, sender, kind, text (≤160)}, edited_at, files, reactions`, plus `from_project` on an agent message with a `source`, and `client_id` when it has one.

**Files.** Originals are kept as sent, up to `HUB_MAX_UPLOAD_MB` (2048). A file in a message is `{id, name, mime, size}`, plus `w` and `h` for an MP4 or QuickTime video whose size can be read, so the app can give it its shape before it loads. A file of the same name in the hub's own `files/` wins over the stored full path, so a data folder that was moved still works.

## HTTP API

JSON in and out. An error is `{error, code?}`. A malformed address is 400, a wrong method outside the API 405, an unknown route 404.

### Routes

*Who:* **user** = an allowed login, with an unlocked session when the lock is on. **login** = an allowed login, locked or not. **action** = user, plus `X-Hub-Action: 1`. **agent** = the agent token. **peer** = a project's peer token. A test (`test/routes.test.ts`) keeps this table complete.

| Method | Path | Who | What it does |
|---|---|---|---|
| GET | `/` | login | the app's page |
| GET | `/index.html` | login | the same page |
| GET | `/manifest.webmanifest` | login | the web app manifest, named after the agent |
| GET | `/icons/:name` | login | the app's icon, in several sizes |
| GET | `/*` | login | any other file of the app |
| GET, HEAD | `/files/:id` | user | a sent file; `?w=480` or `960` a small copy; `?download` |
| GET | `/api/auth/status` | login | the lock's state and the passkeys |
| POST | `/api/auth/lock` | login | lock now; `{all: true}` from an unlocked device locks every one |
| POST | `/api/auth/register/options` | login | start adding a passkey; step-up after the first |
| POST | `/api/auth/register/verify` | login | `{response, name?}` → `{ok, id}` |
| POST | `/api/auth/login/options` | login | start an unlock or step-up; 409 with no passkeys |
| POST | `/api/auth/login/verify` | login | `{response}` → `{ok, id}` |
| POST | `/api/auth/passkeys/rename` | action | `{id, name}`; step-up |
| POST | `/api/auth/passkeys/remove` | action | `{id}`; step-up |
| GET | `/api/messages` | user | a page of messages, newest first |
| POST | `/api/messages` | user | send a text, voice note, answer or reaction |
| POST | `/api/messages/move` | user | file messages under another topic: `{ids, thread}`, `thread: null` for none. Answers with the moved `messages` too |
| POST | `/api/upload` | user | multipart `file` parts → `[{id, name, mime, size}]` |
| POST | `/api/dictate` | user | `{file, refine?}` → a recording's words, tidied |
| POST | `/api/read` | user | `{thread, last_id}`: read up to here |
| GET | `/api/threads` | user | topics, their projects and unread counts; `?lean=1` leaves out the log lines of topics with messages and names the list (`tag`); asked with `have=<tag>`, an unchanged one is `{same}` |
| POST | `/api/threads/:id/archive` | user | archive a topic |
| POST | `/api/threads/:id/unarchive` | user | bring it back |
| GET | `/api/needs` | user | what waits for the user |
| GET | `/api/search` | user | search messages |
| GET | `/api/events` | user | live events (SSE); `?lean=1`: `threads-changed` instead of `threads` |
| GET | `/api/config` | user | the app's settings and which features are on |
| GET | `/api/commands` | user | the agent's slash commands |
| GET | `/api/peers` | user | the sessions the agent can relay to |
| GET | `/api/tasks` | user | the agent's background tasks |
| GET | `/api/presence` | user | what the agent is doing |
| GET | `/api/listening` | user | whether the agent is connected |
| GET | `/api/icons/:name` | user | a project's icon, cached for good |
| GET | `/api/icon` | user | the app icon's `{name, seed}` |
| POST | `/api/icon` | action | `{seed}` |
| GET | `/api/companion` | user | who the companion is; the hub's update state |
| GET | `/api/companion/file` | user | `?name=` SOUL.md, USER.md or MEMORY.md, nothing else |
| GET | `/api/usage` | user | how much of the Claude plan is used |
| POST | `/api/projects/:key/link` | action | set or remove a project's Open app link |
| GET | `/api/timers` | user | scheduled reminders |
| POST | `/api/timers/:id` | action | `{at}`: move one |
| POST | `/api/timers/:id/cancel` | action | cancel one |
| POST | `/api/timers/:id/skip` | action | skip a repeating one once |
| POST | `/api/threads/:id/tools/:tool` | action | open a tool in a topic |
| POST | `/api/projects/:key/tools/:tool` | action | open a project tool's overview |
| POST | `/api/threads/:id/board` | action | the same for `board`, for older apps |
| GET | `/api/tools/:id/icon` | user | a tool's icon |
| GET | `/api/panes` | user | the agent sessions |
| GET | `/api/panes/:id/screen` | user | a session's screen |
| GET | `/api/panes/:id/history` | user | a Claude session's transcript |
| POST | `/api/panes/:id/keys` | action | press keys |
| POST | `/api/panes/:id/prompt` | action | send a prompt, or a terminal's command |
| POST | `/api/panes/:id/text` | action | type into a dialog |
| POST | `/api/shells` | action | open a terminal; step-up |
| POST | `/api/shells/shareable` | action | terminals that could be shared; step-up |
| POST | `/api/shells/share` | action | share one; step-up |
| POST | `/api/shells/:id/close` | action | end or unshare one |
| POST | `/api/shells/:id/disarm` | action | ask for the passkey again |
| GET | `/api/push/key` | user | the public key for Web Push |
| POST | `/api/push/subscribe` | user | register a device |
| POST | `/api/push/unsubscribe` | user | `{endpoint}` |
| POST | `/api/push/status` | user | `{endpoint}` → `{registered, gone}` |
| POST | `/api/push/test` | user | `{endpoint}`: send a test → `{ok, gone, status}`; 404 when not registered |
| POST | `/peer/tell` | peer | a note for the agent |
| GET | `/agent/stream` | agent | messages for the agent (SSE) |
| POST | `/agent/ack` | agent | `{ids}`: received |
| POST | `/agent/handed` | agent | `{ids}`: printed by a watcher |
| POST | `/agent/probe` | agent | `{nonce}`: a health check → `{ok, listeners}` |
| GET | `/agent/version` | agent | `{commit, started}` of the running hub |
| POST | `/agent/send` | agent | send a text, progress, question or approval |
| POST | `/agent/upload` | agent | like `/api/upload` |
| POST | `/agent/update` | agent | change a text, progress or open approval |
| POST | `/agent/react` | agent | `{to, emoji}` |
| POST | `/agent/resolve` | agent | close a card |
| GET | `/agent/history` | agent | read back or search the conversation |
| GET | `/agent/file/:id` | agent | `{path, name, mime, size}` |
| POST | `/agent/threads` | agent | set `title, state, updated` of the threads listed |
| POST | `/agent/threads/:id` | agent | `{title?, state?}` of one |
| POST | `/agent/threads/:id/messages` | agent | `{ids}`: move messages into it |
| POST | `/agent/topics` | agent | publish the open topics |
| POST | `/agent/topics/project` | agent | set the project of topics no longer open |
| POST | `/agent/projects/:name/link` | agent | `{url, label?}`: a project's Open app link |
| POST | `/agent/commands` | agent | replace the slash commands |
| POST | `/agent/peers` | agent | replace the peers |
| POST | `/agent/tasks` | agent | replace the background tasks |
| POST | `/agent/presence` | agent | `{state, detail?, thread?}` |
| GET | `/agent/timers` | agent | scheduled timers; `?all=1` also those ended in the last 30 days |
| POST | `/agent/timers` | agent | set or replace a timer |
| POST | `/agent/timers/cancel` | agent | `{id}` or `{key}` → `{cancelled, ids}` |
| GET | `/agent/peer-tokens` | agent | the projects that can leave notes |
| POST | `/agent/peer-tokens` | agent | make a project's token, or change its folders |
| POST | `/agent/peer-tokens/revoke` | agent | `{project}` |
| GET | `/agent/tools` | agent | installed tools and their instructions |
| GET | `/agent/icon` | agent | as `/api/icon` |
| POST | `/agent/icon` | agent | as `/api/icon` |
| GET | `/agent/companion` | agent | what the companion last reported |
| POST | `/agent/companion` | agent | `{folder?, engine?, model?}`, merged into what is known |

`/api/panes*` is 404 without a multiplexer, `/api/shells*` when terminals are off.

### Messages

- **`GET /api/messages`** `?thread=&limit=` (default 50, at most 200), always newest first. `before=<id>` pages back, `after=<id>` alone gives the next ones after it. `around=<id>` gives a window, about 40% older than that message. `date=YYYY-MM-DD&tz=<getTimezoneOffset()>` gives the same window at the first message on or after that local midnight, or at the newest if there is none; a bad date is 400.
- **`POST /api/messages`** `{kind, thread?, reply_to?, client_id?, …body}`. The same `client_id` (≤64) again stores nothing and returns the first message, so a send can be repeated safely. A reply without a `thread` goes to its target's. A reaction (≤16 characters) replaces the sender's last one; an empty one removes it.
- A text's `refs: [{id, title}]` (at most 20) are the topics it names. One is kept only if that topic exists and `#title` stands in the text. The agent gets them in the body and as `topic_refs`.
- **Answers.** Every question needs an answer: chosen labels or `{other: text}`. A card takes one outcome, answered or closed, and the first one wins: later ones get 409 (`already answered`, `already closed`). The card and the answer are saved together. The app sends the `edited_at` of the card it showed; if the card changed since, 409 `card_changed` and nothing is approved. An approval's answer keeps the `prompt` and `detail` that were approved. `{kind: "answer", to, dismiss: true}` closes a card without an answer and needs no step-up, since nothing is approved.
- **`POST /agent/send`** `{kind, thread?, source?, reply_to?, notify?, client_id?, …body}` → 201 `{id}`, or 200 `{id, duplicate: true}` for a repeated `client_id`. `source` (≤100) names the session the agent passes a message on from. `files` are upload ids or absolute paths; the channel uploads, because the hub can hang on a folder macOS protects. Question ids must differ.
- **`POST /agent/update`** `{id, …}` changes a text, a progress or an open approval. An answered or closed approval is 409, a question 400: send a new one and resolve the old.
- **`POST /agent/resolve`** `{id, reason? (≤200), superseded_by?}`. For any card of the agent's it answers 200 with how the card ended: `{closed: true, state: "resolved", resolved, already?}`, `{closed: false, state: "answered", answered, answered_note?}` or `{closed: false, state: "dismissed"}`. `resolved` is `{by: agent | user, at, reason?, superseded_by?}`.
- **`GET /agent/history`** `?thread=&limit=` (default 30, at most 200) `&before=&q=`, oldest first. `q` searches as `/api/search` does and adds a `snippet`. A full page means there may be more: ask again with `before` = the first id.
- **`POST /api/read`**: `thread` null is messages without a thread; `"*"` or none is All as a whole (older apps). A mark only goes up, and never past the newest message, or later replies would be hidden. The user's other devices hear of it.

### Files

- An upload is written under a hidden name until it is whole. One that breaks off, is too large or is malformed leaves no file and no row.
- `/files/:id` supports ranges (video needs them) and is cached for good.
- **Nothing sent runs as the app.** Every type but pictures (not SVG), video, sound, PDF and plain text is served with a sandbox policy. A script goes out as plain text. A type that isn't a plain `type/subtype` becomes `application/octet-stream`. A PDF has no sandbox, since Chrome shows none in one.
- `?w=480` or `960` gives a copy whose shorter side has that many pixels: JPEG, or PNG when it has transparency. `sips` makes it on the first request, and it stays in `data/thumbs/`, which is safe to delete. The original comes instead without `sips`, for moving pictures and SVG, for pictures up to 60 KB or over 120 megapixels, and for any other `w`.

### The app's files

- `no-cache` with an `ETag` from the content: a change shows at once, an unchanged file costs a 304.
- The page's policy allows scripts, connections and pictures only from the hub (pictures also `data:` and `blob:`), inline styles, and frames only from the tools' origins; `frame-ancestors 'none'`. So a picture from another website in a message doesn't load, and an inline script wouldn't run.

### Lists the agent publishes

Each replaces the whole list, as a bare array or under its name (`{peers: [...]}`).

- **Commands** `{name, description?, args?}`: names `[A-Za-z0-9_-]{1,32}`, a leading `/` is dropped. `GET` → `{commands, updated}`.
- **Peers** `{name, kind?, state?, detail?, project?, path?}`, with `updated?` (ISO or ms) beside the list. A name is 1–64 letters, marks and digits of any script plus `_ . -`, NFC; a leading `@` is dropped. The answer is `{ok, count, rejected: [{name, reason}]}`. `path` is the project's folder, used for its icon and never sent to the app.
- **Tasks** `{id, title, state: running | waiting | done, detail?, started?, thread?}`. One without an id or title is dropped; an unknown state becomes `running`. A `thread` keeps that topic live while the task runs or waits.
- **Presence** `{state: idle | thinking | working, detail? (≤120), thread?}` → `{state, detail, thread, updated}`. Only the latest is kept, in memory. It falls back to idle after 10 minutes without an update and never notifies.
- **Presence's thread** is the agent's focus, null for the main chat. The hub infers it from the newest message newly delivered and from every message the agent sends (never a reaction). A `thread` in the call wins; a call without one keeps it; idle clears it.

### Other answers

- **`GET /api/config`** → `name, login, agent_id, user_name, panes, shells, shell_share, dictation, refine, tools, board`. `board` is the board tool's origin, for older apps.
- **`GET /api/listening`** → `{listening, last, started}`: whether an agent stream is open, when that last changed, when the hub started. After 3 minutes without one the app says the agent isn't connected.
- **`POST /api/dictate`** → `{raw, refined, refine_status: done | failed | timeout | skipped | off}`. 501 without a transcriber, 502 when it fails. The refiner (`HUB_REFINE_CMD`) has 90 s.
- **Voice notes.** `HUB_TRANSCRIBE_CMD` runs on each (`{in}`, `{out}`, 120 s by default). Lines `[M:SS] text` or `[H:MM:SS] text` become cues, and anything before the first cue is dropped as a header; output without cues is plain text. Pending ones run again after a restart.

## Live events

`GET /api/events` (SSE, a ping every 20 s). Nothing is replayed: after a gap the app asks for what it missed.

| Event | Data |
|---|---|
| `message` | a new message |
| `update` | a message whose body changed (progress, an edit, an answer, a transcript) |
| `reaction` | `{to, reactions}` |
| `moved` | `{ids, thread, by?}`: messages moved into a thread; `by: "user"` when done by hand |
| `threads` | as `GET /api/threads` |
| `threads-changed` | `{}`, to a `?lean=1` stream, which then asks for the list (hundreds of KB on a big hub; that answer is compressed, as `GET /api/messages` is) |
| `needs` | `{items}`, once for a burst of changes |
| `commands`, `peers`, `tasks`, `presence`, `listening`, `panes` | as their GET routes |
| `timers` | `{timers}` |
| `icon` | `{seed}` |

## Delivery to the agent

The hub keeps every inbound message (from the user, a peer or the clock) until the agent has it. Claude Code gives no receipt for a channel message, so the adapter gives one.

- `GET /agent/stream` first sends every message not delivered yet, oldest first, then new ones. A voice note waits until its transcript is there or has failed.
- **In the session** (`channel/server.ts`) each message is acked (`/agent/ack`) once the notification is written.
- **A watcher** (`channel/watch.ts`) prints and exits, and the session reads the output later, if it's still alive. So it posts `/agent/handed` instead. The message counts as delivered at the agent's next sign of life.
- **Sign of life:** any agent POST except `/agent/ack`, `/agent/handed`, `/agent/probe`, `/agent/companion`, `/agent/icon` and an idle presence. Going idle doesn't count, since that hook also runs when a session dies. A stream connecting doesn't, and neither does a session starting up.
- Without a sign of life in 2 minutes the message is offered again to every open stream, with `redelivered: true`. A new stream isn't sent a message still waiting for its sign of life.
- A hook names its session in `x-agent-session`. If another session speaks than the one at the hand-off, the message is offered again at once, once per message. The hub remembers the session over its own restart. A session that starts (also one resumed under its old id after a crash) or ends says so with `x-agent-edge: start` or `end`: it has read nothing since the hand-off, so what was handed over is offered again. `/agent/companion` names it too.
- Hand-offs are in a table, so a message offered again after a hub restart is flagged as well.

**Payload:** `id, ts, sender, kind, thread, reply_to, reply_to_text (≤300), body, files` (with local paths), `user` (the login; only on the user's own), `from: {project}` (a peer's), `redelivered`, and for an answer or reaction the message it points at. The stream also carries `probe {nonce}`, which isn't a message.

## Push

Web Push with VAPID keys made on the first run (`data/vapid.json`).

- **What notifies:** an agent text, question or approval unless `notify` is false; a progress only when `done` turns true; a session that starts waiting. Never a peer's note, a timer, a reaction or presence.
- **Payload:** `{title, body (≤120), thread, id, tag?, pane?, url?, card?, needs}`. `needs` is the Needs-you count, shown on the app's icon.
- **Title:** the `source`, else the agent's name. A card's is `Needs you: <topic, source or agent>`; it has its own tag `card:<id>`, so a later message in the topic doesn't replace it, and it opens the queue at that card (`?needs=<id>`).
- **A session's:** its title (the agent's name for its own), "Waiting for you", tag `pane:<id>`, opens `?pane=<id>`. At most one per session in 2 minutes; one that asks again sooner gets its push when the 2 minutes are over, if it still waits.
- Urgent, kept 24 h by the push service. A 404 or 410 removes the address and remembers it, so `subscribe` with a dead address answers `{ok: false, gone: true}` and the app makes a new one. The app checks its registration at every start.

## Needs you

One list, made by the hub (`hub/attention.ts`), behind every count in the app.

- `GET /api/needs` → `{items}`, oldest first: `{key: "card:<id>", type: "card", since, message}` for each question or approval without an outcome, not in an archived topic; `{key: "pane:<id>", type: "session", since, pane, title, project, agent}` for each blocked session. Nothing else counts.
- **The queue** (`web/needs.js`): each card is answered in place and leaves once the hub has the answer. *Later* puts one at the end, on this device. A session shows what it asks, read off its screen by the app.
- *Your move*, not counted: topics in the `you` lane with no question to answer.
- *Change* on an approval asks what to change and sends both as one answer: `approval: ["Change: <note>"]`.

## Chat and composer

**The list** (`web/anchor.js` is the only code that moves it).

- It holds one record: following the end, or message X with its top y px from the list's top. Only a person's scroll or a jump changes the record. After any change of layout the list goes back to it, so media that loads late never moves what is being read (WebKit has no scroll anchoring).
- A view opens where it was left: kept two hours, also on the device, since iOS ends apps in the background. One left at its end opens at the newest.
- "New since 9:48" stands above the first agent message since the view was last read. When it's above the screen, a pill goes there.
- **Reading.** A topic's own view marks the whole topic read. All marks each topic only as far as its messages were on the screen.
- A jump opens a window around the message; until that reaches the newest, live messages are counted, not attached.

**Messages.**

- Markdown, sanitized.
- **Sender line:** the agent's icon and name; `<session or project> · via <agent>` for a message passed on; `<project> → <agent>` for a session's note; `Timer for <agent>`. The project of a passed-on message is saved when it arrives (`source_project`): from the peers list, else from the session's name. It is never the topic's project, since a session can write into another project's topic. In a project's conversation the icon shows only for a sender from another one.
- On a phone Download is the share sheet, because a plain download strands an installed iOS app.

**Sending.**

- A message is put in an outbox on the device before it's sent (`outbox:<client_id>`; recordings in IndexedDB). One window sends, retrying after 1 to 30 s, so nothing is lost or sent twice.
- In All the composer says where a message goes ("To Faye, no topic"). Drafts are kept per topic and per session.
- `/` at the start lists commands and `@` lists peers. Picking one only inserts it, so `/new` can't go out by a stray tap.
- `#` finds a topic by title or project (`web/refs.js`), open ones first, then closed and archived, marked so; a bare `#` lists only open ones. As the first character, picking one opens it with the box ready; what was written after it, and the files, come along. After other words it writes `#Title` into the text, a long title cut short (its `(…)` part left out, then about 40 columns at a word, with `…`), and the message carries `refs`; in the chat that name opens the topic. `# Heading`, `#1`, a link's `#` and a word nothing matches stay text.
- An empty composer records, up to 10 minutes. ✨ makes the recording a draft to review instead of sending it.

**Layout.** From 900 px wide: a sidebar, a column for the chosen project, the conversation. Below that: one view and sheets.

**Updates.** The service worker goes to the network first and to its cache after 3 s. Its cache name `shell-vNN` must equal `APP_VERSION` in `web/app.js`. A waiting update never reloads the page over a recording, an unsent file, a dictation or an open tool.

**At a desk.** Back and Forward go between the places visited; not on a phone, where an edge swipe would do it by accident. 1–9 pick an option of a question. A number never answers an approval or a permission, and never sends.

## Topics and projects

**Threads.** `GET /api/threads` → `{threads, general_unread, general_last, projects: {<key>: icon url}, project_links: {<key>: {url, label}}}`. A thread is `{id, title, state, updated, last, unread, lane, detail, history, project, closed?}`. A thread exists once it has a message or a title.

- `POST /agent/threads` changes only the threads listed. One listed without a state loses its state, except `archived`, which stays.
- `POST /agent/threads/:id`: a missing field keeps its value; `state: "open"` or null clears the state.
- **Archived** topics leave the lists. A new message from the user or the agent brings one back. A reaction, a session's note or a timer doesn't.
- **Moving messages** keeps their ids and times. The moved ones count as read, while replies already waiting there stay unread. An archived thread comes back; unknown ids are ignored. → `{ok, moved}`.

**Topics** are the threads the agent has open. `POST /agent/topics` `[{id, title, lane, detail, updated, project?, path?, history?}]` publishes all of them.

- `lane` is who's next: `you`, `others` or `mine`. `detail` is the next step, one line. `history` is the last 8 lines of its log.
- One left out loses its lane, detail and history, keeps its title and project, and is marked `closed`. Listing it again clears that.
- `POST /agent/topics/project` `{<topic id>: <project> | null}` (≤1000, else 413) sets the project of topics no longer listed → `{ok, count, unknown}`. It never makes a topic or changes a state.

**Projects** come from topics, peers and sessions, matched without regard to case.

- A project's folder is the topic's `path`, a session's folder, or its name looked up under the icon roots (`HUB_ICON_ROOTS`, default the home folder), one level down at most.
- **Icon** (`hub/icons.ts`), only for folders inside those roots: the largest `*icon*.png` in `brand/icon/` or `brand/`, which comes first because that mark was chosen on purpose; else the Xcode app icon; else a web icon. Shrunk to 96 px. Without one, the project's initials.
- **Conversation:** thread `project-<key>` (or `project-<key>~…`) talks to the project's session. Its messages start with `@<peer> `, which the app hides, so the agent's normal relay handles them.
- **Open app link:** https, or http on localhost; no user info; ≤500 characters; `label` ≤24. An empty or null `url` removes it. It opens in the browser, never inside the app.

**One status scale.** Red: the user must act (lane `you`, a blocked session, an error). Amber: someone else has it (`others`, a waiting peer). Green: moving (`mine`, working). Empty: nothing happening. A live topic, one the agent or a running or waiting task is on, pulses green unless it's red. A project shows its worst.

**Moving a message.** Its menu files it under another topic, or none, with Undo, also back into a topic that was gone without it. Every open view stays where it is (`moved` with `by: "user"`).

**Quiet topics.** In All topics, those without a message for three weeks fold away at the end, unless something in them is unread or waits for an answer. They can be archived together, with one Undo.

**What's new.** "↑ N new" goes up to the first message that came since the last look. In All it stays on offer over a restart until those topics are read. A view opened at a kept place counts what came below it.

## Search

- `GET /api/search?q=&thread=&type=&before=&limit=` (default 30, at most 100), newest first, each with a `snippet` of about 140 characters. `q` is at most 200 characters and 8 words.
- Every word must appear as part of the text, in any case; `%` and `_` are plain characters. Words of 3 or more characters use the trigram index; shorter ones, common in Chinese and Japanese, and a search inside one topic read the rows.
- `type` is `photo`, `video`, `audio` or `file`; it also works without words.
- Indexed: text, transcripts, card prompts and options, file names. Not answers or reactions, which point at messages that are. The index follows every edit.
- The app lists projects, topics and sessions by name first (`web/find.js`), then messages.

## Sessions

See and answer agent sessions in a terminal multiplexer. On when herdr (`HUB_HERDR_BIN`) or Rex (its installed CLI or `HUB_REX_BIN`; `off` disables it) is there. All of that is in `hub/panes.ts`. The hub calls the CLI with an argument list, never a shell.

**The list.** `GET /api/panes` → `{panes, updated, providers}`.

- A pane is `{id, title, agent, status, cwd, project, focused, changed, from, stale?, shell?, companion?}`. `status` is `idle`, `working`, `blocked`, `done` or `unknown`. `companion: true` marks the companion's own session: its transcript is the main chat, so it shows its screen.
- A provider is `{name, ok, since, next_try}`: since when it hasn't answered, when it's asked again.
- The hub polls every 3 s while someone looks at sessions, 6 s with an app open, 15 s otherwise, and 0.6 s after a write. SSE `panes` goes out when something changed.
- **Not answering is not ended.** When a multiplexer fails, its panes stay as last seen for 10 minutes with `stale: true`; after that, asking for one is 503. One session that hangs while the others answer stays listed for as long as its multiplexer names it. The app never calls a session ended from a list that lacks it while a multiplexer is silent. Only a 404 means the session ended. A stale pane never notifies, and one that returns in the same state isn't news. A multiplexer's first answer notifies nobody.

**Rex is asked gently**, because hundreds of calls a second once froze it.

- At most 4 `rex` processes run at once, 2 for the list and 2 for the user. After a failed list the hub waits 5 s, doubling to 5 minutes.
- Every call passes `--autostart=false`: starting Rex again would end every session in it.
- Every call about a block names its session, since Rex 1.0 finds it no other way. The CLI is the newest build's in Rex's server folder, since `Versions/Current` can stay on an old one.

**The screen.** `GET /api/panes/:id/screen?lines=` (default 60, at most 400) `&ansi=1` → `{id, text, ansi?, status, updated}`. The app reads it every 1.5 s, joins lines wrapped at the desk's width and wraps them for the phone (`web/term.js`). The real pane is never resized. After two failed reads the app says it can't reach the session and stops answers until a read works.

**Writing.** One write at a time per session, each kept in `pane_actions`. Just before each, the hub asks that session alone who is in front: a pane that is gone, or has no agent in it, is 404, so a prompt never lands in a plain shell.

- `keys {keys, expect?, cursor?}`: at most 8 of `1`–`9`, `y`, `n`, `enter`, `esc`, `tab`, `shift+tab`, `up`, `down`, `left`, `right`, `space`, `backspace`; `ctrl+c` for terminals only.
- `prompt {text, files?, confirm?}`: up to 4000 characters and 4 pictures (upload ids). Each picture becomes a line `Picture: <path>`, since Claude Code reads a picture from a path. `confirm` is for terminals.
- `text {text, expect?}`: types without Enter, also under a dialog; no control characters.
- `expect` is the question being answered (`questionKey` in `web/dialog.js`), `cursor` the option that arrows count from. The hub reads the screen again; if it asks something else, nothing is sent: 409 `question_changed`.
- Errors: `agent_blocked` 409 (a prompt while a dialog is up), `agent_not_found` 404, `unreachable` 503, `timeout` 504, others 502. `typed` (502) means the text went in but Enter failed; the app clears its line so it isn't typed twice. `maybe` (502) means the paste timed out: it may be there, so the app keeps the line and says to look first. After a timeout no Enter is sent again: it could answer a dialog that came up since.

**Dialogs as cards** (`web/dialog.js`). A Claude Code question, permission prompt or short menu at the bottom of the screen becomes a card. Anything it can't read with confidence stays on the screen, with a row of keys. A digit picks an option, or ticks a box in a multi-select, where Next sends the right arrow. A menu without numbers takes arrows and Enter. Cancel sends Esc.

**The transcript** (`hub/transcript.ts`), Claude sessions only. `GET /api/panes/:id/history?before=&after=&session=&limit=` (default 20, at most 100) → `{id, session, items, next, end}`, or 404 `no_transcript`.

- The file is found through the session's process id, else the only live session in that folder; never by a guess between several.
- `before` pages back by byte offset: `next` is where the page starts, null at the file's start. `after=<end>` reads what was added since, and adds `more` when it stopped at 4 MB and `errors` (the `tid`s of tool calls that failed). Offsets count only with the same `session`: another one answers `{session, reset: true}`, an offset past the end `restart`.
- Items: `user`, `assistant`, `tool` (one line, ≤160, with `tid` and `error?`), `peer`, `note`, `queue`. Text is cut at 8000 characters (`cut`). Thinking, meta lines and sidechains are left out.
- Lines over 4 MB are skipped, and one page reads at most 32 MB.

**As chat.** A Claude session opens as its transcript, with the screen one tap away. A prompt sent while it works is queued, as at the desk. The send button is Stop (Esc) while it works and the line is empty, except for 1.5 s after a send, so a second tap can't stop what was just sent. An ended session keeps its chat and what was typed.

## Terminals

Plain shells (`hub/shells.ts`). Off unless `HUB_SHELLS` is `on`, `rex` or `herdr`; they need the passkey lock.

- Only a terminal the user opened or shared here is ever shown, two at most (409 `too_many`).
- **Folders:** real paths inside the icon roots. `data/shells.json` (`HUB_SHELLS_FILE`) can add `projects`, `deny` folders, and allow sharing with `share: true`.
- **Open:** `POST /api/shells` `{pane}` (in that session's folder) or `{project}`. A terminal already open there is returned (`reused`). It is a login zsh with a short fixed environment and none of the hub's settings, plus `BEBOP_SHELL=1`.
- **Share:** `shareable` → `{terminals: [{id, title, cwd, project, backend}]}`: plain panes in allowed folders, never one that ran an agent or is named after one. `share {id}` takes one of those.
- **Typing** goes through `/api/panes/:id/prompt` (one line) and `keys`; `text` is refused. It needs a step-up or a write in the last 5 minutes; `disarm` ends that, and the app calls it when it goes to the background.
- A risky command (deleting, `sudo`, `git push`, piping into a shell and so on) is 409 `confirm` with a `reason` until sent with `confirm: true`. This is a speed bump, not a sandbox.
- **Identity:** the shell's process id is noted. Before each write and once a minute, another process, an agent in front or a missing pane ends it. A multiplexer that doesn't answer ends nothing.
- **End:** when the user leaves or closes it, after 10 minutes idle (a running command counts as use for up to 2 hours), and when the hub starts. An opened terminal is closed, and only after its process is checked; a shared one is only no longer shown.
- **Other errors:** `lock_off` 403, `stepup` 403, `no_folder`, `share_off` and `not_shareable` 404, `not_allowed` 400.

## Reminders

Timers the agent sets (`hub/clock.ts`). They are in the hub, so they outlive its session.

- **Set:** `{text (≤2000), at, repeat?, thread?, key? (≤100), id?}` → the timer with `due_local` and `replaced`; 201 when new. `at` is ms or ISO 8601 with a time; without an offset it's the hub machine's local time. A date alone, a time more than 60 s past or more than 5 years ahead is refused.
- `repeat` is `daily`, `weekdays`, `weekly` or `every N m|h|d`, at least 15 minutes apart. Day repeats keep the clock time across time changes.
- With an `id`, or a `key` that a scheduled timer has, it replaces that timer: a `thread` or `repeat` left out is cleared, a `key` left out is kept. A `key` another scheduled timer has is 409.
- **Firing** stores a `clock` message in the timer's thread and moves the timer on, in one step. It reaches the agent like a user message, shows quietly, and never notifies or counts as unread. One missed while the hub was down fires once at the next start, with `late: true`; missed repeats don't pile up. A timer that can't fire is tried again every 15 s.
- **The user** can move, cancel or skip one. A timer that doesn't repeat can't be skipped (400). The agent gets a note with `change: moved | cancelled`, `due`, `was`, `by`, and `skipped: true` for a skip. That note shows nowhere in the app.

## Notes from sessions

`bebop tell` lets a project's session leave the agent a note without knowing its session, and nothing is lost while the agent restarts.

- **Tokens.** `POST /agent/peer-tokens {project, folders, rotate?}` → `{project, made, rotated, folders, token_file}`. For a project that has a token it only replaces the folders; `rotate: true` makes a new one. A folder belongs to one project (409); `/` and the home folder are refused. The token goes to `data/peer-tokens/<project>.token` (0600), the folder map to `folders.json` beside it. All sessions run as one user, so a token names the sender; it isn't a wall between sessions.
- **`POST /peer/tell`** `{text, files?, thread?, session?}` → 201 `{id, thread}`. The project is the token's, never the request's. `thread` defaults to `project-<key>`; another must belong to the project (400). `session` is only a claim, and is shown as one.
- **Limits:** text ≤16,000 characters (413), 10 files, 20 notes per project in 10 minutes (429).
- **Files** are absolute paths, symlinks resolved, inside the project's folders, the icon roots or the temp folders; no hidden path segment, no `*.token`, nothing in the hub's data folder.
- A note reaches the agent like a user message, with `from: {project}` and no `user`. It doesn't notify, count as unread or bring back an archived topic. Leaving one is no sign of life.
- **`bebop tell "text" [file …] [--thread <id>]`**, or `-` for stdin, picks the project by the deepest registered folder around the working one. Exit 0 sent, 1 refused, 2 usage or no token here, 3 hub unreachable. `BEBOP_HUB_URL` and `BEBOP_DATA_DIR` override the defaults.

## Tools

A tool is a separate web app shown beside the chat in a frame, whose posts go into the topic as the user's. It has a manifest, an entry in the hub's list, and speaks [bebop-tool v1](#bebop-tool-v1). `examples/tools/hello` is the smallest one.

### Manifest

`bebop-tool.json` at the tool's root, checked in `hub/tools.ts`:

| Field | Rule |
|---|---|
| `bebop` | `1` |
| `id` | `^[a-z][a-z0-9]{1,15}$`; not chat, message, user, kind, thread, image, file, voice, raw, dictated, answer, reply or tool, because it prefixes the channel's meta keys |
| `name` | ≤40 characters |
| `version?`, `description?` | ≤40, ≤300 |
| `icon?` | an `.svg`, `.png` or `.webp` path inside the tool |
| `scope?` | `topic` (default) or `project` |
| `frame` | `{url, link?, allow?}`. `url` starts with `/` and contains `{instance}`; both paths may use `{page}`. `link` defaults to `url` without its query. `allow`: ≤10 frame permissions it asks for |
| `instance?` | `{pattern}`: a regex (≤200) that accepts the hub's ids, `[A-Za-z0-9_-]{6,64}` |
| `ref?` | ≤6 keys `[a-z]{1,16}`, not `id`: the only keys a post may carry. A project tool also gets `page` |
| `install?` | ≤10 argument lists, never a shell string |
| `serve?` | `{command?, port?, health?}`, `command` as an argument list of 1–40 strings (≤500 each) |
| `secrets?` | ≤20 names of environment variables it may take from the hub's; never `HUB_*` |
| `requires?` | `{claudeLogin?}` |
| `agent?` | `{cli?, instructions?}`: what the agent is told; `{cli}` in the text becomes the absolute path. ≤2000 characters, of which the agent gets 800 |

### Listing and installing

- `data/tools.json` (`HUB_TOOLS_FILE`) is an array, or `{tools: [...]}`, of `{source, origin, port?, run?, env?, allow?}`. The hub reads it once, at start. A bad entry is logged and skipped; the first tool with an id wins.
- `source` is a folder, used in place, or `git+<url>#<ref>`. `origin` is where the app reaches the tool: https, or http on localhost, and never the hub's own, because the frame may use same-origin features. `allow` grants frame permissions beyond `clipboard-write` and `fullscreen`.
- Only `bun run tools` (`scripts/tools.ts`: `add`, `install`, `list`, `update`, `remove`) fetches code. It shows the manifest and the exact commands and asks first; off a terminal it needs `--yes`. A clone goes to `tools/<id>/` beside the list and is pinned in `tools.lock.json` to its commit. Removed clones go to the Trash.
- The hub loads a git tool only when the checkout is at the pinned commit, the ids match, and its install steps succeeded for that commit. Nothing updates by itself.

### Running (`run: true`)

- The hub starts `serve.command` in the tool's folder, in its own process group. Output goes to `data/logs/tools/<id>.log`, which moves to `.log.1` over 10 MB.
- **Environment,** later ones win: `PATH HOME USER LOGNAME SHELL TMPDIR LANG TERM TZ`, `LC_*`, `MISE_*`, its `secrets`, and with `requires.claudeLogin` the Claude login (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`); `BEBOP_HUB_ORIGIN` (the app's origins, separated by spaces); the entry's `env`; `PORT` (the entry's `port`, else `serve.port`) and `BEBOP_TOOL_ID`. Never `HUB_*`.
- **Health:** `GET http://127.0.0.1:<PORT><serve.health or />`, 2 s, status under 400 is up. Asked every second until it's up, then every 5 s.
- When it exits, the rest of its group is ended and it restarts after 1 s, doubling to 60 s, back to 1 s after a healthy minute. It isn't started on a port something else holds, since that server would pass the health check.
- Stopping the hub sends SIGTERM, then SIGKILL after 5 s. A pid file lets the next hub end a server that a crashed one left.

### Instances and pages

- Opening a tool → `{tool, instance, origin, frame, link, scope, page}`, plus `project` from the project route. The instance is made on first use from the thread id or project key: other characters become `-`, 6–64 long, `-2`, `-3` when taken. An unknown tool is 404.
- A **topic tool** has one instance per topic; its `page` is the thread id.
- A **project tool** has one instance per project (`desk` when the topic has none) and a page per topic, plus the page `overview`. The project route opens `overview`; its body may give the project's `name`; for a topic tool it is 400. The first instance of a project takes over an existing topic instance of that tool.
- `POST /api/messages` takes `tool: {id, instance, ref, link?}`. It is kept only if the instance is this thread's. `ref` keeps the manifest's keys with string (≤200) or number values; `link` (≤500) only on the tool's origin. Anything else is dropped and the message still goes.
- **A project tool's post** goes to its page's topic whatever `thread` says: `ref.page`, else the thread it was sent in, must be a page of that instance or a topic of its project, else 400. `overview` has a topic of its own, `<key>~<tool>`, made at the first post.
- `GET /api/config` lists `tools: [{id, name, version, icon, origin, scope, frame, link, allow, up}]`. `up` is true or false for a tool the hub runs, else null.

### In the app

One panel at a time: a column on a wide window, a full sheet on a phone. It follows the topic with the same tool. The frame has `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"` and `referrerpolicy="origin"`. It can't navigate the app, and browsers ignore `alert`, `prompt` and `confirm` in it. After 12 s without an answer the panel says so.

## bebop-tool v1

The public contract between the app and a tool's page, over `postMessage`.

**Envelope.** Every message is an object with `protocol: "bebop-tool"`, `v: 1` and a `type`. The app accepts one only from the tool's origin and from the frame's own window, and posts only to the tool's origin, never `*`. A tool should talk only to `window.parent`, after `init` only to the origin that sent it, and send a CSP `frame-ancestors` with the hub's origins (`BEBOP_HUB_ORIGIN`).

| Tool → app | Fields | Meaning |
|---|---|---|
| `hello` | `versions: [1]` | send until `init` arrives; ignored unless the list has `1` |
| `ready` | `link?` | the page is up; `link` (on the tool's origin) is used for "Open on its own" |
| `status` | `text`, `busy` | a line under the panel's title, 80 characters shown; also counts as `ready` |
| `post` | `id`, `text`, `key`, `link?`, `files?`, `ref?` | put a message in the topic as the user |

| App → tool | Fields | Meaning |
|---|---|---|
| `init` | `instance`, `page: {id, title}`, `title`, `agent: {id, name}`, `user: {name}` | the answer to `hello`; `title` equals `page.title` |
| `post-ack` | `id`, `ok`, `error?` (≤200) | the post is in the topic, or was refused |

**`post` fields**

- `id`: a string of at most 100 characters, given back in `post-ack`. A post without one is ignored.
- `text`: trimmed and cut at 4000 characters. A post with no text and no files is refused.
- `key`: names the post for good; the first 200 characters count. The same `key` from the same instance posts once, so a tool may retry after a timeout. Without a `key` every try posts again.
- `link`: ≤500 characters, on the tool's origin. Without one, the link from `ready` is used.
- `ref`: `{key: string | number}`. Only the manifest's `ref` keys are kept, strings up to 200 characters.
- `files`: at most 4 of `{name, mime, data}`, 10 MB in all. `mime` is `image/png`, `image/jpeg`, `image/webp`, `application/json` or `text/plain`. `data` is a data URL whose type equals `mime`; or for JSON an object or string; or for text a string. In names, characters outside `A-Z a-z 0-9 _ . - space` become `_`; the rest is cut at 100.

**What arrives.** The message reads `📌 <Tool>: <text>` (`📌 Board #2: …` when the text starts with `#<number>`), then a blank line and the link. It carries `tool: {id, instance, ref, link}`. Its `client_id` is `tool:<id>:` and the first 40 hex characters of SHA-256 of `<instance>:<key>`. The agent gets `tool=<id>`, `<id>_id=<instance>` and `<id>_<key>` for each ref key.

**Pace.** One post every 2 s per tool. A sooner one waits in a queue of 5 and is acked once sent. 20 in a minute at most, counting queued ones. Sending may take 9 s after leaving the queue, so a tool should wait about 30 s for its ack.

**Errors** in `post-ack`: `empty post`, `at most 4 files`, `file type not allowed: <mime>`, `bad file data`, `files too large (10 MB in all)`, `no topic`, `timed out`, `too many posts; wait a moment` (queue full), `too many posts; wait a minute`, `upload failed (HTTP <status>)`, or the hub's own.

**Board's older protocol.** A tool with the id `board` may still speak `board-host` v1: `hello` → `init {deliver: [agent id], defaultAnswerer: agent id, user}`; `status {drawing, openThreads}`; `comment {id, context}` → `comment-ack`. `context.boardId` must be the instance. The post is `#<n>: <text>` with `board-snapshot.png` and `board-context.json`, ref `{thread, number}` and the comment's id as `key`. `HUB_BOARD_ORIGIN` still adds a built-in `board` tool; both are deprecated.

## Settings, icon and usage

- **App icon** (`web/mark.js`, `hub/raster.ts`): drawn from the agent's name and a seed, 0–99999, or -1 for the original mark. Served as `icon.svg`, `mark.svg`, `maskable.svg`, `icon-192.png`, `icon-512.png`, `maskable-512.png`, `apple-touch-icon-180.png` and `favicon-64.png` under `/icons/`. iOS keeps the old Home Screen icon until the app is added again.
- **Companion:** `GET /api/companion` → `{name, role, engine, model, since, folder, files: [{name, size, modified}], bebop}`. `role` is the first sentence of its SOUL.md. `bebop` compares the hub's checkout with its remote, fetched at most once an hour: `{running, commit, date, state: current | available | unknown, behind, ahead, source, reason}`.
- **Claude usage:** `GET /api/usage` → `{windows: {five_hour?, seven_day?}}`, each `{used (0–100), resets_at, updated}` in epoch seconds.
  - Read, at most every 15 s, from files a status line step writes (`README.md`, Claude usage).
  - Only reports for the latest reset still ahead count. `used` is the highest of them, since an idle session keeps an older, lower number. A report more than 20 points below means usage was reset inside the window, and the count starts again there.

## Backups

`hub/backup.ts`. How to restore is in `README.md`, Backups.

- One minute after a start, then once each day, checked hourly. `HUB_BACKUP_DIR`: default `<data>/backups`, `off` for none.
- `hub-YYYY-MM-DD.sqlite` (0600) is checked before it gets its name. Kept: the newest 7, and the first of each of the 4 weeks before. Only files with exactly that name are ever removed; `files/` only grows.
- A chosen folder must exist, and one under `/Volumes` must be on a mounted drive: the hub never makes it, or a missing drive would fill the main disk.
- Left out: `agent.token`, `vapid.json`, the tools and terminals files, peer tokens.

## Publishing the app

`hub/published.ts`, `scripts/app.ts`: so unfinished work in `web/` doesn't reach the phone.

- `bun run app publish` copies `web/` to `data/app/v<number>-<8 hex>/` and names it in `data/app/current.json` (`{current, history}`, six earlier ones). `back` returns to the one before; `direct` serves `web/` itself.
- The hub reads `current.json` on every request, so no restart is needed. No file, a bad name or a copy that isn't whole: `web/` is served.
- Publishing is refused when `APP_VERSION` and the shell version differ, a file is missing or doesn't parse, or that version was already published with other files.

## Channel adapter

`channel/`, for Claude Code. `HUB_URL`, `HUB_TOKEN_FILE`.

**`server.ts`** is an MCP stdio server with the `claude/channel` capability. Each message becomes `notifications/claude/channel` with `{content, meta}`; `HUB_INBOUND=off` leaves only the tools. An ack that fails is sent again, and a message waiting for its ack isn't shown twice. It reconnects after 1 to 30 s.

- **Meta:** `chat_id` (`hub`), `message_id`, `ts`, `kind`, `user`, `thread`, `reply_to`, `reply_to_text`, `redelivered="1"`; `answer_to`, `dismissed="1"`; `image_path`, `file_paths` (joined with `;`), `file_names`; `voice_path`, `voice_duration`; `topic_refs` (ids of the topics named with `#`, joined with `;`), `topic_ref_titles` (same order; a `;` in a title becomes a space); `dictated` (`refined` or `raw`), `raw_transcript_path`; `tool`, `<tool>_id`, `<tool>_<key>`; `from_project`, `from_session`; `timer_id`, `due`, `repeat`, `key`, `late="1"`, `change`, `by`. Paths are never in the content.
- **Safety:** a `<` before `channel` or `system-reminder` is written `&lt;`, in messages and tool results, so text can't forge a block. In lists an entry's later lines are indented, so they can't pass for another entry. A peer's note says it is information, not the user's word.
- **Tools:** `reply`, `ask`, `approve`, `resolve`, `progress`, `react`, `history`, `topic`, `set_threads`, `set_commands`, `set_peers`, `set_tasks`, `presence`, `schedule`, `timers`, `cancel_timer`.
- **Arguments** (`channel/args.ts`) are checked before anything is sent. What can only mean one thing is put right (`"#12"` for an id); what would be lost is refused, with the argument's name; an unknown argument is ignored and named in the result.
- Each send has a `client_id` and is tried again after 0.5, 2 and 5 s, so a hub restart neither loses nor doubles it.
- At start it tells the hub its folder and engine, and adds the installed tools' instructions to its own.

**`watch.ts`** receives without the channel flag: it prints the next message as a `<channel>` tag, reports the hand-off and exits, which wakes the session. Once it has printed it exits 0 whatever the hub does. Exit 2: the token is unreadable or refused. Exit 3: 5 failed connects in a row (`HUB_WATCH_FAIL_AFTER`); `--patient` keeps trying.

**`check.ts`** `[--strict] [--hello TEXT] [--quiet]` checks the settings, the token and a round trip. Exit 0 ok, 2 settings, 3 unreachable, 4 token refused.

**`scripts/presence.ts`** `<state> [detail]` or `--hook` prints nothing, always exits 0 and takes at most 1.5 s, so it can't hold up a session. With `HUB_ENV_FILE` set, it and the watcher take no default settings, and it reports failures on stderr.

**Facts about channels** (Claude Code docs, checked 2026-10-20; a research preview):

- Meta keys must match `[A-Za-z0-9_]`; others are dropped without a word. `source` is the MCP server's name, so it must be named `hub`.
- A custom channel loads with `claude --dangerously-load-development-channels server:hub`.
- A stdio server that negotiates MCP revision 2026-07-28 is not registered as a channel: set `MCP_PROTOCOL_NEGOTIATION=legacy`.

## Quality bar

- `bun test` stays green, and each change brings its test. Browser tests are in `test/browser` (`README.md`, Tests).
- Every change to the app bumps the shell version (`web/sw.js`) and `APP_VERSION` together, and a new route goes in the table above. Tests check both.
- Prefer the platform (`Bun.serve`, `bun:sqlite`, SSE) to a dependency.
- Nothing personal in the repo: no names, hosts, tokens or home paths.
