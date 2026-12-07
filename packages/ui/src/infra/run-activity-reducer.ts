import type { RunActivityFrame } from "./types";

// Rolling window of reduced activity items kept per run. Older items scroll out
// once exceeded so a long agent run cannot accumulate unbounded rendered state.
export const ACTIVITY_MAX_ITEMS = 500;

// Cap applied to a single accumulated text paragraph (UTF-8 bytes). One
// pathological message cannot dominate memory or the DOM; the paragraph is
// truncated with a visible marker once this is exceeded.
export const ACTIVITY_MAX_PARAGRAPH_BYTES = 65536;

// Cap applied to what is kept of one tool call's input and of its output
// (UTF-8 bytes each). A file read or a test run returns more than a feed can
// show; the card keeps the head and says so.
export const ACTIVITY_MAX_TOOL_DETAIL_BYTES = 32768;

const TRUNCATION_MARKER = " […truncated]";

// A tool call's life as the feed shows it: pending while the model is still
// writing the call, running once it is dispatched, then completed or error.
export type ToolStatus = "pending" | "running" | "completed" | "error";

export type EventTone = "info" | "warn" | "error";

export interface StreamActivityItem {
  readonly itemType: "text" | "reasoning";
  readonly key: string;
  readonly text: string;
  readonly at: string;
  // True while frames for this block keep arriving; the feed shows a caret.
  readonly streaming: boolean;
}

export interface ToolActivityItem {
  readonly itemType: "tool";
  readonly key: string;
  readonly toolName: string;
  // One line saying what the call does: the command, the file, the pattern.
  readonly summary: string;
  readonly status: ToolStatus;
  readonly input: unknown;
  readonly output: string | null;
  readonly error: string | null;
  readonly at: string;
}

export interface SessionStatusActivityItem {
  readonly itemType: "session-status";
  readonly key: string;
  readonly label: string;
  readonly at: string;
}

export interface EventLineActivityItem {
  readonly itemType: "event-line";
  readonly key: string;
  readonly label: string;
  readonly tone: EventTone;
  readonly at: string;
}

export interface RunUpdateActivityItem {
  readonly itemType: "run-update";
  readonly key: string;
  readonly updateId: string;
  readonly message: string;
  readonly at: string;
}

export type ActivityItem =
  | StreamActivityItem
  | ToolActivityItem
  | SessionStatusActivityItem
  | EventLineActivityItem
  | RunUpdateActivityItem;

type StreamKind = "text" | "reasoning";

// The frames an agent run emits that say nothing about what the model is
// doing — bookkeeping OpenCode records around a turn. They are dropped here
// rather than rendered; anything not listed and not handled below still shows
// as a line, so a new kind of frame is seen, not lost.
const IGNORED_KINDS: ReadonlySet<string> = new Set([
  "session.created",
  "session.renamed",
  "session.agent.selected",
  "session.model.selected",
  "session.metadata.updated",
  "session.instructions.updated",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
  "session.usage.updated",
  "session.usage.recorded",
  "session.message.content.updated",
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.step.ended",
  "session.tool.input.delta",
  "session.tool.progress",
  "session.compaction.delta",
  "session.shell.started",
  "session.shell.ended",
]);

// Object fields of a tool input, or none when the input is not an object.
function objectFields(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function textOf(fields: Record<string, unknown>, names: readonly string[]): string {
  for (const name of names) {
    const value = text(fields[name]);
    if (value !== null && value.trim().length > 0) {
      return value;
    }
  }
  return "";
}

// A tool summary is one line: a command written across several lines is shown
// on one, with its line breaks marked, so one card never grows the feed.
function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

// One line saying what a tool call does — the command a shell runs, the file
// a read, write or edit touches, the pattern a search looks for — so the feed
// reads without opening the call. A tool this does not know is described by
// its most telling argument, else by its input.
export function describeToolCall(toolName: string, input: unknown): string {
  const fields = objectFields(input);
  switch (toolName) {
    case "shell":
    case "bash":
      return singleLine(`$ ${textOf(fields, ["command"])}`).slice(0, 500);
    case "read":
    case "write":
    case "edit":
    case "patch":
      return singleLine(textOf(fields, ["path", "filePath"])).slice(0, 500);
    case "grep":
    case "glob":
    case "find": {
      const scope = singleLine(textOf(fields, ["path", "filePath"]));
      const pattern = singleLine(textOf(fields, ["pattern"]));
      return (scope.length > 0 ? `${pattern} in ${scope}` : pattern).slice(0, 500);
    }
    case "task":
      return singleLine(textOf(fields, ["description"])).slice(0, 500);
    case "webfetch":
      return singleLine(textOf(fields, ["url"])).slice(0, 500);
    case "websearch":
      return singleLine(textOf(fields, ["query"])).slice(0, 500);
    case "skill":
      return singleLine(textOf(fields, ["name", "id"])).slice(0, 500);
    default: {
      const telling = singleLine(
        textOf(fields, ["description", "query", "pattern", "path", "filePath", "command", "url", "message", "name", "id"]),
      );
      if (telling.length > 0) {
        return telling.slice(0, 500);
      }
      if (Object.keys(fields).length === 0) {
        return "";
      }
      return JSON.stringify(fields).slice(0, 500);
    }
  }
}

// The text a finished tool call returned: every text piece of its content, in
// order. A file piece has no text to read and is named instead.
export function toolOutputText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const pieces: string[] = [];
  for (const piece of content) {
    const fields = objectFields(piece);
    const pieceText = text(fields.text);
    if (fields.type === "text" && pieceText !== null) {
      pieces.push(pieceText);
    } else if (fields.type === "file") {
      pieces.push(`[file: ${text(fields.name) ?? text(fields.uri) ?? "?"}]`);
    }
  }
  return pieces.join("");
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8ByteLength(value: string): number {
  return encoder.encode(value).length;
}

// Longest prefix of `text` whose UTF-8 encoding fits in `maxBytes`, never
// splitting a multibyte character.
function truncateToUtf8Bytes(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.length <= maxBytes) {
    return value;
  }
  let cut = maxBytes;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) {
    cut -= 1;
  }
  return decoder.decode(bytes.subarray(0, cut));
}

// `value` capped at `maxBytes` of UTF-8, with a visible marker once cut.
function capped(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) {
    return value;
  }
  return truncateToUtf8Bytes(value, maxBytes) + TRUNCATION_MARKER;
}

function statusLabel(status: unknown): string {
  const fields = objectFields(status);
  switch (fields.type) {
    case "busy":
      return "busy";
    case "idle":
      return "idle";
    case "retry": {
      const message = text(fields.message);
      const attempt = typeof fields.attempt === "number" ? String(fields.attempt) : "?";
      return message === null ? `retrying (attempt ${attempt})` : `retrying (attempt ${attempt}): ${message}`;
    }
    default:
      return typeof fields.type === "string" ? fields.type : "unknown";
  }
}

function errorMessage(error: unknown): string {
  const fields = objectFields(error);
  return text(fields.message) ?? (Object.keys(fields).length === 0 ? "unknown error" : JSON.stringify(error));
}

function clockTime(epochMs: unknown): string {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) {
    return "an unknown time";
  }
  return new Date(epochMs).toLocaleTimeString(undefined, { hour12: false });
}

// The block a streamed frame belongs to: one assistant message holds its text
// and reasoning in numbered blocks, and every frame of a block names both.
function streamKey(kind: StreamKind, payload: Record<string, unknown>): string | null {
  const messageID = payload.assistantMessageID;
  if (typeof messageID !== "string" || messageID.length === 0) {
    return null;
  }
  return `${kind}-${messageID}-${String(payload.ordinal)}`;
}

function toolCallID(payload: Record<string, unknown>): string | null {
  return typeof payload.id === "string" && payload.id.length > 0 ? payload.id : null;
}

// Stateful reducer that folds the OpenCode 2.x session events of one run into
// an ordered list of readable items. The text and the reasoning the model
// streams each chain into one block per message block, and a tool call is one
// card that fills in as the model writes it, it runs and it returns; anything
// else that is worth a line becomes one. Tool cards update in place by call
// id. The list is pruned to ACTIVITY_MAX_ITEMS (oldest dropped), a block is
// byte-capped, and so is what a tool card keeps of its input and output.
export class RunActivityReducer {
  private readonly orderedKeys: string[] = [];
  private readonly itemByKey: Map<string, ActivityItem> = new Map();
  private readonly streamText: Map<string, string> = new Map();
  private readonly streamBytes: Map<string, number> = new Map();
  private readonly truncatedKeys: Set<string> = new Set();
  private openStreamKey: string | null = null;
  private counter = 0;

  public push(frame: RunActivityFrame): void {
    if (IGNORED_KINDS.has(frame.kind)) {
      return;
    }
    const payload = frame.payload;
    switch (frame.kind) {
      case "run.update":
        this.closeOpenStream();
        this.append({
          itemType: "run-update",
          key: `update-${this.nextId()}`,
          updateId: text(payload.updateId) ?? "",
          message: text(payload.message) ?? "",
          at: frame.at,
        });
        return;
      case "session.text.started":
        this.openStream("text", payload, frame.at);
        return;
      case "session.text.delta":
        this.appendStream("text", payload, frame.at);
        return;
      case "session.text.ended":
        this.finishStream("text", payload, frame.at);
        return;
      case "session.reasoning.started":
        this.openStream("reasoning", payload, frame.at);
        return;
      case "session.reasoning.delta":
        this.appendStream("reasoning", payload, frame.at);
        return;
      case "session.reasoning.ended":
        this.finishStream("reasoning", payload, frame.at);
        return;
      case "session.tool.input.started":
        this.closeOpenStream();
        this.mergeTool(payload, frame.at, (existing) => withToolName(existing, text(payload.name)));
        return;
      case "session.tool.input.ended":
        this.closeOpenStream();
        this.mergeTool(payload, frame.at, (existing) => withInput(existing, parseToolInput(payload.text)));
        return;
      case "session.tool.called":
        this.closeOpenStream();
        this.mergeTool(payload, frame.at, (existing) => {
          const called = withInput(existing, payload.input);
          // A card that already returned is left as it is: the call event
          // was repeated or arrived late.
          if (called.status !== "pending") {
            return called;
          }
          return { ...called, status: "running" };
        });
        return;
      case "session.tool.success":
        this.closeOpenStream();
        this.mergeTool(payload, frame.at, (existing) => ({
          ...existing,
          status: "completed",
          output: capped(toolOutputText(payload.content), ACTIVITY_MAX_TOOL_DETAIL_BYTES),
        }));
        return;
      case "session.tool.failed":
        this.closeOpenStream();
        this.mergeTool(payload, frame.at, (existing) => ({
          ...existing,
          status: "error",
          output: capped(toolOutputText(payload.content), ACTIVITY_MAX_TOOL_DETAIL_BYTES),
          error: errorMessage(payload.error),
        }));
        return;
      case "session.status":
        this.closeOpenStream();
        this.append({
          itemType: "session-status",
          key: `status-${this.nextId()}`,
          label: statusLabel(payload.status),
          at: frame.at,
        });
        return;
      case "session.idle":
        this.closeOpenStream();
        this.append({ itemType: "session-status", key: `status-${this.nextId()}`, label: "idle", at: frame.at });
        return;
      case "session.execution.started":
        this.notice("Agent started", "info", frame.at);
        return;
      case "session.execution.succeeded":
        this.notice("Agent finished", "info", frame.at);
        return;
      case "session.execution.failed":
        this.notice(`Agent failed: ${errorMessage(payload.error)}`, "error", frame.at);
        return;
      case "session.execution.interrupted":
        this.notice(`Agent interrupted (${text(payload.reason) ?? "unknown reason"})`, "warn", frame.at);
        return;
      case "session.step.failed":
        this.notice(`Model step failed: ${errorMessage(payload.error)}`, "error", frame.at);
        return;
      case "session.retry.scheduled":
        this.notice(`Retrying (attempt ${String(payload.attempt)}) at ${clockTime(payload.at)}`, "warn", frame.at);
        return;
      case "session.compaction.started":
        this.notice("Compacting context…", "info", frame.at);
        return;
      case "session.compaction.ended":
        this.notice("Context compacted", "info", frame.at);
        return;
      case "session.compaction.failed":
        this.notice(`Compaction failed: ${errorMessage(payload.error)}`, "error", frame.at);
        return;
      case "permission.asked":
        this.notice(
          `Permission requested: ${singleLine([payload.action, ...(Array.isArray(payload.resources) ? payload.resources : [])].join(" "))}`,
          "warn",
          frame.at,
        );
        return;
      case "permission.replied":
        this.notice(`Permission ${text(payload.reply) ?? "answered"}`, "info", frame.at);
        return;
      default:
        // A kind this reducer does not know is shown by its name rather than
        // dropped: what OpenCode sends is seen, and can be given a better
        // line here.
        this.notice(frame.kind, "info", frame.at);
        return;
    }
  }

  public getItems(): ActivityItem[] {
    const result: ActivityItem[] = [];
    for (const key of this.orderedKeys) {
      const item = this.itemByKey.get(key);
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }

  public clear(): void {
    this.orderedKeys.length = 0;
    this.itemByKey.clear();
    this.streamText.clear();
    this.streamBytes.clear();
    this.truncatedKeys.clear();
    this.openStreamKey = null;
  }

  private nextId(): number {
    this.counter += 1;
    return this.counter;
  }

  // A line about the run itself. What was streaming has stopped: the agent
  // that streamed it is no longer at it.
  private notice(label: string, tone: EventTone, at: string): void {
    this.closeOpenStream();
    this.append({ itemType: "event-line", key: `event-${this.nextId()}`, label, tone, at });
  }

  // A block starts streaming: it is placed in the feed now, before whatever
  // follows it, and is the block the feed shows as live.
  private openStream(kind: StreamKind, payload: Record<string, unknown>, at: string): void {
    const key = streamKey(kind, payload);
    if (key === null) {
      return;
    }
    this.closeOpenStream();
    if (this.itemByKey.has(key)) {
      this.upsert({ ...(this.itemByKey.get(key) as StreamActivityItem), streaming: true });
    } else {
      this.streamText.set(key, "");
      this.streamBytes.set(key, 0);
      this.upsert({ itemType: kind, key, text: "", at, streaming: true });
    }
    this.openStreamKey = key;
  }

  private appendStream(kind: StreamKind, payload: Record<string, unknown>, at: string): void {
    const key = streamKey(kind, payload);
    const delta = text(payload.delta);
    if (key === null || delta === null) {
      return;
    }
    if (!this.itemByKey.has(key)) {
      // The block's start frame was not seen (the feed opened mid-block, or
      // the stream reconnected): the block begins with this delta.
      this.closeOpenStream();
      this.streamText.set(key, "");
      this.streamBytes.set(key, 0);
      this.upsert({ itemType: kind, key, text: "", at, streaming: true });
      this.openStreamKey = key;
    }
    if (this.truncatedKeys.has(key)) {
      return;
    }
    let accumulated = this.streamText.get(key) ?? "";
    let bytes = this.streamBytes.get(key) ?? 0;
    accumulated += delta;
    bytes += utf8ByteLength(delta);
    if (bytes > ACTIVITY_MAX_PARAGRAPH_BYTES) {
      accumulated = truncateToUtf8Bytes(accumulated, ACTIVITY_MAX_PARAGRAPH_BYTES) + TRUNCATION_MARKER;
      this.truncatedKeys.add(key);
    }
    this.streamText.set(key, accumulated);
    this.streamBytes.set(key, bytes);
    // A delta for a block that is not the live one makes it live again: a
    // tool card may have been placed after it in the meantime, and the block
    // stays where it is, ahead of that card.
    this.setStreaming(this.openStreamKey, false);
    this.openStreamKey = key;
    this.replaceStream(key, accumulated, true);
  }

  // A block ended: its end frame carries the whole text, which replaces what
  // the deltas added up to — the authoritative text when a delta went missing.
  private finishStream(kind: StreamKind, payload: Record<string, unknown>, at: string): void {
    const key = streamKey(kind, payload);
    if (key === null) {
      return;
    }
    const whole = text(payload.text);
    if (!this.itemByKey.has(key)) {
      this.closeOpenStream();
      this.streamText.set(key, "");
      this.streamBytes.set(key, 0);
      this.upsert({ itemType: kind, key, text: "", at, streaming: false });
    }
    if (this.openStreamKey === key) {
      this.openStreamKey = null;
    }
    if (whole === null) {
      this.replaceStream(key, this.streamText.get(key) ?? "", false);
      return;
    }
    if (this.truncatedKeys.has(key)) {
      // The block is over its cap; what was kept stays as it is.
      this.replaceStream(key, this.streamText.get(key) ?? "", false);
      return;
    }
    const textKept = capped(whole, ACTIVITY_MAX_PARAGRAPH_BYTES);
    if (textKept !== whole) {
      this.truncatedKeys.add(key);
    }
    this.streamText.set(key, textKept);
    this.streamBytes.set(key, utf8ByteLength(textKept));
    this.replaceStream(key, textKept, false);
  }

  private closeOpenStream(): void {
    this.setStreaming(this.openStreamKey, false);
    this.openStreamKey = null;
  }

  private setStreaming(key: string | null, streaming: boolean): void {
    if (key === null) {
      return;
    }
    const item = this.itemByKey.get(key);
    if (item === undefined || !isStreamItem(item) || item.streaming === streaming) {
      return;
    }
    this.upsert({ ...item, streaming });
  }

  private replaceStream(key: string, textValue: string, streaming: boolean): void {
    const item = this.itemByKey.get(key);
    if (item === undefined || !isStreamItem(item)) {
      return;
    }
    this.upsert({ ...item, text: textValue, streaming });
  }

  private mergeTool(
    payload: Record<string, unknown>,
    at: string,
    merge: (existing: ToolActivityItem) => ToolActivityItem,
  ): void {
    const callID = toolCallID(payload);
    if (callID === null) {
      return;
    }
    const key = `tool-${callID}`;
    const existing = this.itemByKey.get(key);
    const card: ToolActivityItem = isToolItem(existing)
      ? existing
      : { itemType: "tool", key, toolName: "tool", summary: "", status: "pending", input: {}, output: null, error: null, at };
    this.upsert(merge(card));
  }

  // Update an existing item in place (preserving its position and the time it
  // first appeared) when its key is already tracked; otherwise append a new
  // item at the end.
  private upsert(item: ActivityItem): void {
    const existing = this.itemByKey.get(item.key);
    if (existing !== undefined) {
      this.itemByKey.set(item.key, withFirstSeenAt(item, existing));
      return;
    }
    this.orderedKeys.push(item.key);
    this.itemByKey.set(item.key, item);
    this.prune();
  }

  // Append an item whose key is always new (status markers, notices, run
  // updates). Distinct keys keep each entry its own block.
  private append(item: ActivityItem): void {
    this.orderedKeys.push(item.key);
    this.itemByKey.set(item.key, item);
    this.prune();
  }

  private prune(): void {
    while (this.orderedKeys.length > ACTIVITY_MAX_ITEMS) {
      const droppedKey = this.orderedKeys.shift() as string;
      this.itemByKey.delete(droppedKey);
      this.streamText.delete(droppedKey);
      this.streamBytes.delete(droppedKey);
      this.truncatedKeys.delete(droppedKey);
      if (this.openStreamKey === droppedKey) {
        this.openStreamKey = null;
      }
    }
  }
}

function isStreamItem(item: ActivityItem): item is StreamActivityItem {
  return item.itemType === "text" || item.itemType === "reasoning";
}

function isToolItem(item: ActivityItem | undefined): item is ToolActivityItem {
  return item !== undefined && item.itemType === "tool";
}

// An item keeps the time it first appeared, so a block that streams for a
// minute does not move its timestamp as it grows.
function withFirstSeenAt(item: ActivityItem, existing: ActivityItem): ActivityItem {
  if (item.at === existing.at) {
    return item;
  }
  return { ...item, at: existing.at };
}

// A tool card named by the frame that told of its call: the summary follows
// from the name and the input the card already has.
function withToolName(existing: ToolActivityItem, name: string | null): ToolActivityItem {
  if (name === null) {
    return existing;
  }
  return { ...existing, toolName: name, summary: describeToolCall(name, existing.input) };
}

// A tool card given the input of its call, when the frame carried one: the
// input is kept and the summary follows from it. A frame without an input
// leaves what the card already knows.
function withInput(existing: ToolActivityItem, input: unknown): ToolActivityItem {
  if (input === undefined || input === null) {
    return existing;
  }
  return { ...existing, input, summary: describeToolCall(existing.toolName, input) };
}

// The input of a tool call as its end frame carries it: the JSON text the
// model wrote. Text that does not parse is not an input yet; the call event
// brings the input as an object.
function parseToolInput(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}
