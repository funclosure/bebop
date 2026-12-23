# Changelog

What changed, newest first. "v" with a number is the version of the app (the shell version, in Settings → About). What Bebop does today is in `SPEC.md`.

## 2026-12-23

- **v162** `#` in the message box finds a topic: first in the box it opens it, after other words it names it, and the agent is told which topic was meant.
- **v161** An update never leaves an open page with half the old app (WebKit). The topic list is asked for again after a failure. Undoing a move keeps an answer given meanwhile.
- **v160** A third of the data when the app opens on a phone: the topic list and messages are sent compressed, the list only when it changed, and solid screenshots get a small JPEG copy.
- **v159** Readable text on red in dark mode; plainer Settings; a new setup says at once when no agent is connected.
- **v158** Move a message to another topic. Topics quiet for three weeks fold away. Lock all devices. A message handed over right before a crash comes back also when the session resumes. The list keeps following its end; what's new stays on offer until it's read; a silent multiplexer no longer ends a session on the Mac.
- **v157** All marks a topic read only as far as its messages were on the screen; a pill goes up to what came while you were away. Hanging uploads give up. Removing a passkey ends its device's notifications. Sessions shows what a waiting session asks. The reading place survives an app that iOS ended.
- **v156** Topic names inside the list of All, to try: Settings → Appearance, off at first.
- Publishing the app: `bun run app publish`, `back` and `direct`, without a restart.
- Sessions stay listed, as last seen, while Rex or herdr doesn't answer, and the app says so. A key tap waits for its own session only. Far fewer calls to Rex.
- A message handed to a session that ends before reading it goes to the next one.
- **v154** A reminder opens to its whole text and can be skipped once. One tap fills in a card's recommended answers. Each status dot has a word.
- **v153** Faster: search, small copies of pictures, app files sent only when they changed, a topic list that doesn't read the whole history.
- **v152** Back to the search results, a day to go to, a first-run checklist, steps for blocked notifications. An approval that changed since you opened it isn't approved. A send is tried again without posting twice.
- **v151** An app update the browser leaves waiting is asked again, never over a recording, a file or a draft.
- **v150** Back and Forward between places, number keys for a session's question, text that stays selected on a session's screen.
- **v149** A session that can't be reached says so and can't be answered. An ended one keeps its chat and your words.
- The agent's `history` can page back and search.
- Locking closes open event streams. A sent file can't run as the app, and the page runs only its own scripts.
- Moving messages into a topic keeps waiting replies unread.

## 2026-12-22

- **v148** Search also finds projects, topics and sessions by name. Mac keys.
- **v147** A message list that stays put, and a "New since" line.
- **v146** One Needs you queue behind every count.
- **v145** Text typed for a session stays with it. An update waits for a recording.
- Only the app's own page can change anything in the hub.
- An answer reaches only the question it was for. An answered approval can't be edited.
- A prompt is never typed into the shell an ended session left behind.
- In All, the composer says where a message goes.
- Daily backups of the database and files.
- One outbox for all windows. A broken upload leaves nothing behind.
- Notifications: each device checks that the hub can really reach it.
- The agent's tools check their arguments. Text can't forge a channel block. New `topic` tool. The watcher prints a message once and always exits.
- Browser tests.

## 2026-12-15

- Rex 1.0: the newest build's CLI, the session named on every call, far fewer calls.

## 2026-12-01 to 2026-12-03

- Sessions as chat: the transcript is the view, the screen one tap away. Queue while it works, Claude Code's suggested prompt, Stop and Esc, pictures to a session.
- Diffs on a session's screen are folded.
- A project's `brand/` folder comes first for its icon.
- Claude usage: a reset inside the week shows.
- The topic row in All stays put at the end of the list.

## 2026-11-19 to 2026-11-26

- Topic header: one row for the topic, floating in All, which waits for the list to settle. All topics in the name button's list.
- Sender line: who each message is from, with the project's icon.
- Claude usage meter.
- Media that loads late no longer moves the list.
- A fired timer reads as a message from the clock. A right-click no longer drags a picture.

## 2026-11-16

- Notes from project sessions (`bebop tell`), and timers the agent can set.

## 2026-11-05 to 2026-11-13

- The agent can close a card it no longer needs, and you can dismiss one.
- Open app links on projects.
- Sketch, an example tool.
- A band with Retry when the hub can't be reached.
- Drag files onto a conversation. Voice notes work after setup (whisper.cpp).
- Settings: Companion and Bebop. The app's icon is drawn from the agent's name.
- Each hub has its own passkey user, so two hubs on one host don't clash. A passkey for a phone by QR code.

## 2026-11-04

- Tools: `bebop-tool.json`, the bebop-tool v1 protocol, tools from git, tools the hub runs, project tools. They replace boards.
- Terminals: open or share one (off by default).
- Sessions: Load earlier, from the transcript.
- Received means read: a hand-off counts at the agent's next sign of life.
- Health check, setup skill and update path. Peer names in any script.
- Passkeys can be renamed and removed in Settings.
- Open in Rex was added and removed the same day.

## 2026-11-01 to 2026-11-03

- Topics grouped by who's next, then projects, with one status scale and live topics.
- Project conversations. Two panes on a wide window.
- Project icons.
- Rex beside herdr.
- Boards: a topic's whiteboard. Moving messages into a topic.
- A now-playing bar for audio.

## 2026-10-26 to 2026-10-28

- Passkey lock: to open the app and to answer approvals. Settings.
- The Bebop icon. Save for attachments.
- Prepared for open source.

## 2026-10-23 to 2026-10-25

- Sessions (herdr): the list, a screen fitted to the phone, keys, dialogs as cards, multi-select, dictating a prompt.
- Dictation: a recording becomes a prompt to review.
- Search by kind. Swiping between photos. Pasting a photo.

## 2026-10-20 to 2026-10-22

- First version: the hub, the Claude Code channel and the app, with cards, push and an offline outbox.
- Slash commands and peers, voice notes, presence, background tasks.
- Search, jump to a day, archived topics.
- The watcher, for sessions without the channel flag.
- Text files open in the app. The share sheet for files on a phone.
