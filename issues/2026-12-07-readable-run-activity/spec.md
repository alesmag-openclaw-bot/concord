# A run's Activity reads as what the agent says, thinks and does

Date: 2026-12-07. Driver: operator request of 2026-12-06, from the
production host. The run page's Activity section — opened to follow a review
that was running — showed a line per session event and nothing of what the
model was doing: a hundred rows reading `15:52:50.007 session.reasoning.delta`
one after another, the tool calls as cards of JSON. Direction: "Concord is
streaming data to the frontend but we cannot really see it in a useful way.
When text/thinking is streamed, it must be displayed as a sentence/piece of
text to which we continue to append items, but it appears as a single
paragraph/message until next so we can easily read what the model is doing.
[…] If the agent is calling some shell command or reading/writing some file,
we want to see the command and file read/written too."

## Intent

A run's Activity reads like a transcript: what the model thinks as one piece
of text that grows while it streams, what it says as a message, each tool
call as one line saying what it does and how it stands — the command, the
file — with what it returned a click away. A reader opens a run that is
working and follows it without opening anything.

## Root cause

The engine forwards every OpenCode session event of a run to the browsers
subscribed to that run, and does so correctly. The dashboard's reducer,
though, was written for the event shapes of the OpenCode 1.x SDK bus —
`message.part.updated` frames whose part carried text, reasoning or tool
state — and the runner has driven the 2.x HTTP API since
c1a9195, whose events are `session.text.*`, `session.reasoning.*`,
`session.tool.*` and their kin. No 2.x event matched a branch of the
reducer, so every frame fell through to the one branch that renders a
frame's kind and nothing else. The frames were reduced, and what they said
was dropped.

## Naming conventions

The reducer (`packages/ui/src/infra/run-activity-reducer.ts`) folds each
kind of OpenCode 2.x session event by name. An `ActivityItem` is one of:
`text` and `reasoning` (a `StreamActivityItem`: `key`, `text`, `at`,
`streaming`), `tool` (a `ToolActivityItem`: `toolName`, `summary`,
`status`, `input`, `output`, `error`), `session-status`, `event-line`
(`label`, `tone`) and `run-update`. A tool call's `ToolStatus` is `pending`
while the model writes the call, `running` once it is dispatched, then
`completed` or `error`. `describeToolCall(toolName, input)` is the one line
saying what a call does; `toolOutputText(content)` is the text of its
result. The card is `run-activity-tool.vue`; the feed `run-activity.vue`;
the time of a line is `activity-time.vue`, which a narrow screen shows
without its milliseconds.
The caps are `ACTIVITY_MAX_ITEMS` (500), `ACTIVITY_MAX_PARAGRAPH_BYTES`
(64 KB per block) and `ACTIVITY_MAX_TOOL_DETAIL_BYTES` (32 KB each of a
card's input and output). No API surface, event, frame or configuration
changes: `run.activity` frames are what they were.

## Contracts

**Streamed text.** `session.text.started`, `session.text.delta` and
`session.text.ended` chain into one block per message block — named by
`assistantMessageID` and `ordinal` — and so do the three `session.reasoning`
events, each kind a block of its own. A block is placed when it starts or
when its first delta arrives, and keeps that place and that time while it
grows: the server sends a reasoning's `ended` after the next tool call's
`input.started`, and the thinking stays above the call. An `ended` frame
carries the block's whole text, which replaces what the deltas added up to:
when the event stream reconnected mid-block and a delta went missing, the
block still ends saying what the model said. Only the block streamed to
last is `streaming`; a tool event, a notice or an update closes it, while
bookkeeping frames do not.

**Tool calls.** A call is one card, keyed by the call's `id`, that fills in
as the model writes it (`input.started`: its name, `pending`; `input.ended`:
its input), as it is dispatched (`called`: `running`) and as it returns
(`success`: `completed`, with the text pieces of its content as `output`;
`failed`: `error`, with the server's reason). Each frame carries what the
card needs on its own, so a card is created by whichever frame arrives
first and a frame that repeats or arrives late never moves a card back: a
card that returned stays returned. The summary follows from the name and
the input — `$ <command>` for a shell, the path for a read, write or edit,
the pattern and its scope for a search, the most telling argument for a
tool the reducer does not know, else its input as JSON. A frame that names
no call is not a call and is ignored.

**The rest of a turn.** The agent starting, finishing, failing or being
interrupted, a retry scheduled, a permission asked or answered, a
compaction begun, ended or failed, a model step that failed: one line each,
with the tone of what it says. `session.status` and `session.idle` keep the
status marker. The frames that only record a turn's bookkeeping — steps,
usage, inbox, instructions, the session's own lifecycle, a call's input
deltas and progress — render nothing. A kind the reducer does not know is
shown by its name: what OpenCode sends is never dropped silently.

**The feed.** Reasoning is on the page as it streams and may be folded per
block. On a narrow screen a card's line wraps — the call and its state
first, what it does below — and a line's time shows no milliseconds.
The block that is streaming shows a caret. The feed keeps its end in
view while the reader is at the bottom of the page and stops following the
moment they scroll up. The Activity section of a run that is running or
waiting for an answer is open and subscribed from the moment its page is
opened; a run that is over, or waiting for a window or for quota, opens as
before. A card's input and whole output enter the page only when asked
for.

**Caps.** As before, 500 items with the oldest dropped, 64 KB per block
with a visible marker. A card keeps 32 KB each of its input and of its
output, the same marker.

## Architecture

The change is the dashboard's and the reducer's alone. The engine keeps
forwarding every session event of a run without reading it, as it did: the
reducer is where an event becomes something to read, and it reads the
events by the shapes the installed OpenCode 2.x server emits on
`/api/event`, which were captured from a live session to write it. The
store reduces frames per run as before; the run page subscribes as before.
`RunActivity` renders the feed and follows its end; `RunActivityTool`
renders a card and owns whether its details are open; nothing else changed.

## Approach

Tests first, in the UI suite, on frames shaped as the captured events.
The reducer: the chaining of reasoning and of text per message block; a
block placed when it starts and kept above the call that follows; the end
frame's whole text replacing an incomplete chain; one block live at a time
and what closes it; the byte cap; a card through pending, running and done,
and failed with its reason; a card created by whichever frame comes first
and never moved back; one card per call in order; a frame naming no call;
the caps on a result; the lines of the rest of a turn and their tones; the
bookkeeping that renders nothing; an unknown kind shown by its name; the
pruning that forgets a pruned block. The feed: reasoning on the page
unguarded, the caret while streaming and gone when ended, folding, a
message apart from the thinking, a call's command and state, its preview
and its details on request, a file read and written, a failure's reason,
the lines around the work. The run page: the section open and subscribed
for a run that is working and closed otherwise, and closed and unsubscribed
when folded away.

The UI suite stands at 193 tests, from 153; the engine suite is unchanged
at 920.

## Appendix

The reasoning was already collapsed behind a control before this change,
for the frames that would have reached it; it is on the page now because
the direction asked to read what the model is doing as it does it, and a
fold per block keeps a long think out of the way. A card's details are
closed by default for the opposite reason: a file read or a test run is
more text than a feed needs for every call made, and the one line and the
preview say what happened. Tool names and their inputs are read by name
where the server's are known (`shell`, `read`, `write`, `edit`, `grep`,
`glob`, `task`, `webfetch`, `websearch`, `skill`) and by their most telling
argument everywhere else, so a tool this reducer has not seen still reads
as a line.
