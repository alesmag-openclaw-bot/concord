import { describe, it, expect } from "vitest";

import {
  RunActivityReducer,
  ACTIVITY_MAX_ITEMS,
  ACTIVITY_MAX_PARAGRAPH_BYTES,
  ACTIVITY_MAX_TOOL_DETAIL_BYTES,
  describeToolCall,
  toolOutputText,
  type ActivityItem,
  type StreamActivityItem,
  type ToolActivityItem,
} from "./run-activity-reducer";
import type { RunActivityFrame } from "./types";

// The frames below carry the shapes of the OpenCode 2.x session events as the
// installed server emits them on /api/event, which the engine forwards as
// run.activity frames: `payload` is the event's data object.
const SESSION = "ses_db2d6b4aeffe1n5GIKUuMkpIIb";
const MESSAGE = "msg_24d29514f001IkRZudm6581uQ8";
const CALL = "call_8ae3e157595f4552a93afc58";

function frame(kind: string, data: Record<string, unknown>, at: string): RunActivityFrame {
  return {
    runId: "run-1",
    consumerId: "c-1",
    sessionId: SESSION,
    kind,
    payload: { sessionID: SESSION, ...data },
    at,
  };
}

function reasoningDelta(delta: string, at: string, ordinal: number = 0, messageID: string = MESSAGE): RunActivityFrame {
  return frame("session.reasoning.delta", { assistantMessageID: messageID, ordinal, delta }, at);
}

function reasoningEnded(text: string, at: string, ordinal: number = 0, messageID: string = MESSAGE): RunActivityFrame {
  return frame("session.reasoning.ended", { assistantMessageID: messageID, ordinal, text }, at);
}

function textDelta(delta: string, at: string, ordinal: number = 0, messageID: string = MESSAGE): RunActivityFrame {
  return frame("session.text.delta", { assistantMessageID: messageID, ordinal, delta }, at);
}

function toolInputStarted(name: string, at: string, callID: string = CALL): RunActivityFrame {
  return frame("session.tool.input.started", { assistantMessageID: MESSAGE, id: callID, name }, at);
}

function toolInputEnded(input: Record<string, unknown>, at: string, callID: string = CALL): RunActivityFrame {
  return frame("session.tool.input.ended", { assistantMessageID: MESSAGE, id: callID, text: JSON.stringify(input) }, at);
}

function toolCalled(input: Record<string, unknown>, at: string, callID: string = CALL): RunActivityFrame {
  return frame("session.tool.called", { assistantMessageID: MESSAGE, id: callID, input, executed: false }, at);
}

function toolSuccess(content: unknown[], at: string, callID: string = CALL): RunActivityFrame {
  return frame("session.tool.success", { assistantMessageID: MESSAGE, id: callID, content, executed: false }, at);
}

function toolFailed(message: string, at: string, callID: string = CALL): RunActivityFrame {
  return frame("session.tool.failed", { assistantMessageID: MESSAGE, id: callID, error: { type: "tool.execution", message } }, at);
}

function singleTool(reducer: RunActivityReducer): ToolActivityItem {
  const tools = reducer.getItems().filter((item) => item.itemType === "tool");
  expect(tools).toHaveLength(1);
  return tools[0] as ToolActivityItem;
}

function singleStream(reducer: RunActivityReducer): StreamActivityItem {
  const blocks = reducer.getItems().filter((item) => item.itemType === "text" || item.itemType === "reasoning");
  expect(blocks).toHaveLength(1);
  return blocks[0] as StreamActivityItem;
}

describe("RunActivityReducer — the thinking the model streams", () => {
  it("chains the reasoning deltas of one message block into one block that is live while it streams", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.reasoning.started", { assistantMessageID: MESSAGE, ordinal: 0 }, "t0"));
    reducer.push(reasoningDelta("The user wants ", "t1"));
    reducer.push(reasoningDelta("a specific ", "t2"));
    reducer.push(reasoningDelta("sequence.", "t3"));

    expect(reducer.getItems()).toHaveLength(1);
    const block = singleStream(reducer);
    expect(block.itemType).toBe("reasoning");
    expect(block.text).toBe("The user wants a specific sequence.");
    expect(block.streaming).toBe(true);
    // The block keeps the time it started, not the time of its latest delta.
    expect(block.at).toBe("t0");
  });

  it("ends the block on session.reasoning.ended with the whole text that frame carries", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("The user wa", "t1"));
    // A delta went missing — the stream reconnected — so the end frame's
    // text is the authority on what the block says.
    reducer.push(reasoningEnded("The user wants a specific sequence.", "t2"));

    const block = singleStream(reducer);
    expect(block.text).toBe("The user wants a specific sequence.");
    expect(block.streaming).toBe(false);
  });

  it("places the block when it starts, ahead of the tool call that follows it", () => {
    const reducer = new RunActivityReducer();
    // As the server orders it: the call's input starts streaming before the
    // reasoning's end frame is sent.
    reducer.push(frame("session.reasoning.started", { assistantMessageID: MESSAGE, ordinal: 0 }, "t0"));
    reducer.push(reasoningDelta("Run it.", "t1"));
    reducer.push(toolInputStarted("shell", "t2"));
    reducer.push(reasoningEnded("Run it.", "t3"));

    expect(reducer.getItems().map((item) => item.itemType)).toEqual(["reasoning", "tool"]);
    expect(singleStream(reducer).streaming).toBe(false);
  });

  it("opens one block per message block: a new message or ordinal starts another", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("first", "t1"));
    reducer.push(reasoningDelta("second", "t2", 1));
    reducer.push(reasoningDelta("third", "t3", 0, "msg_another"));

    const blocks = reducer.getItems() as StreamActivityItem[];
    expect(blocks.map((block) => block.text)).toEqual(["first", "second", "third"]);
    expect(blocks.map((block) => block.streaming)).toEqual([false, false, true]);
  });

  it("keeps text and reasoning of one message block apart", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.reasoning.started", { assistantMessageID: MESSAGE, ordinal: 0 }, "t0"));
    reducer.push(reasoningDelta("thinking", "t1"));
    reducer.push(frame("session.text.started", { assistantMessageID: MESSAGE, ordinal: 1 }, "t2"));
    reducer.push(textDelta("saying", "t3", 1));
    reducer.push(frame("session.text.ended", { assistantMessageID: MESSAGE, ordinal: 1, text: "saying" }, "t4"));

    expect(reducer.getItems().map((item) => item.itemType)).toEqual(["reasoning", "text"]);
    expect((reducer.getItems()[1] as StreamActivityItem).text).toBe("saying");
  });

  it("marks only the block streamed to last as live", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("first", "t1"));
    reducer.push(textDelta("then this", "t2"));

    const blocks = reducer.getItems() as StreamActivityItem[];
    expect(blocks.map((block) => block.streaming)).toEqual([false, true]);
  });

  it("closes the live block when a tool call, a notice or an update follows it", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("first", "t1"));
    reducer.push(toolInputStarted("read", "t2"));
    expect(singleStream(reducer).streaming).toBe(false);

    const other = new RunActivityReducer();
    other.push(textDelta("a message", "t1"));
    other.push(frame("session.execution.succeeded", {}, "t2"));
    expect(singleStream(other).streaming).toBe(false);
  });

  it("caps a block at ACTIVITY_MAX_PARAGRAPH_BYTES with a visible marker and drops what streams after", () => {
    const reducer = new RunActivityReducer();
    const chunk = "x".repeat(10_000);
    for (let i = 0; i < 10; i++) {
      reducer.push(reasoningDelta(chunk, `t${i}`));
    }
    reducer.push(reasoningDelta(" and more", "t10"));

    const block = singleStream(reducer);
    expect(block.text.endsWith("[…truncated]")).toBe(true);
    expect(block.text).not.toContain("and more");
    const visible = block.text.slice(0, block.text.length - " […truncated]".length);
    expect(new TextEncoder().encode(visible).length).toBeLessThanOrEqual(ACTIVITY_MAX_PARAGRAPH_BYTES);
  });

  it("clears what it reduced", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("first", "t1"));
    reducer.push(toolInputStarted("shell", "t2"));
    reducer.clear();
    expect(reducer.getItems()).toEqual([]);
    // And reduces again from nothing.
    reducer.push(textDelta("after", "t3"));
    expect(singleStream(reducer).text).toBe("after");
  });
});

describe("RunActivityReducer — tool calls", () => {
  it("is one card that fills in as the model writes the call, it runs and it returns", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolInputStarted("shell", "t1"));
    reducer.push(toolInputEnded({ command: "echo capture-check" }, "t2"));
    reducer.push(toolCalled({ command: "echo capture-check" }, "t3"));
    reducer.push(toolSuccess([{ type: "text", text: "capture-check\n" }], "t4"));

    expect(reducer.getItems()).toHaveLength(1);
    const card = singleTool(reducer);
    expect(card.toolName).toBe("shell");
    expect(card.summary).toBe("$ echo capture-check");
    expect(card.status).toBe("completed");
    expect(card.output).toBe("capture-check\n");
    expect(card.error).toBeNull();
    // The card keeps the time the call first appeared.
    expect(card.at).toBe("t1");
  });

  it("shows a call as pending while the model writes it and as running once it is dispatched", () => {
    const pending = new RunActivityReducer();
    pending.push(toolInputStarted("write", "t1"));
    expect(singleTool(pending).status).toBe("pending");
    expect(singleTool(pending).summary).toBe("");

    const written = new RunActivityReducer();
    written.push(toolInputStarted("write", "t1"));
    written.push(toolInputEnded({ path: "notes.txt", content: "hello\n" }, "t2"));
    const card = singleTool(written);
    expect(card.status).toBe("pending");
    expect(card.summary).toBe("notes.txt");
    expect(card.input).toEqual({ path: "notes.txt", content: "hello\n" });

    written.push(toolCalled({ path: "notes.txt", content: "hello\n" }, "t3"));
    expect(singleTool(written).status).toBe("running");
  });

  it("carries the input from the call event when the input frames were not seen", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolCalled({ path: "notes.txt" }, "t1"));
    const card = singleTool(reducer);
    expect(card.toolName).toBe("tool");
    expect(card.summary).toBe("notes.txt");
    expect(card.status).toBe("running");
  });

  it("names the call from its input-start frame even when that frame follows the call", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolCalled({ command: "ls" }, "t1"));
    reducer.push(toolInputStarted("shell", "t2"));
    const card = singleTool(reducer);
    expect(card.toolName).toBe("shell");
    expect(card.summary).toBe("$ ls");
    expect(card.status).toBe("running");
  });

  it("shows a failed call with the error the server gives", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolInputStarted("read", "t1"));
    reducer.push(toolCalled({ path: "notes.txt" }, "t2"));
    reducer.push(toolFailed("File not found: notes.txt", "t3"));

    const card = singleTool(reducer);
    expect(card.status).toBe("error");
    expect(card.error).toBe("File not found: notes.txt");
    expect(card.summary).toBe("notes.txt");
  });

  it("leaves a card that already returned as it is when the call event arrives late", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolSuccess([{ type: "text", text: "ok" }], "t1"));
    reducer.push(toolCalled({ command: "ls" }, "t2"));
    expect(singleTool(reducer).status).toBe("completed");
  });

  it("keeps each call its own card, in the order the calls appear", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolInputStarted("shell", "t1", "call_a"));
    reducer.push(toolSuccess([{ type: "text", text: "a" }], "t2", "call_a"));
    reducer.push(toolInputStarted("read", "t3", "call_b"));
    reducer.push(toolCalled({ path: "b.ts" }, "t4", "call_b"));
    reducer.push(toolSuccess([{ type: "text", text: "b" }], "t5", "call_a"));

    const cards = reducer.getItems() as ToolActivityItem[];
    expect(cards.map((card) => card.toolName)).toEqual(["shell", "read"]);
    expect(cards.map((card) => card.status)).toEqual(["completed", "running"]);
  });

  it("ignores a tool frame that names no call", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.tool.called", { assistantMessageID: MESSAGE, input: { command: "ls" } }, "t1"));
    expect(reducer.getItems()).toEqual([]);
  });

  it("keeps a file piece of a result by its name and joins the text pieces", () => {
    expect(toolOutputText([{ type: "text", text: "read " }, { type: "file", name: "a.png", uri: "file:///a.png" }, { type: "text", text: "done" }])).toBe("read [file: a.png]done");
    expect(toolOutputText(undefined)).toBe("");
  });

  it("caps what a card keeps of a result at ACTIVITY_MAX_TOOL_DETAIL_BYTES", () => {
    const reducer = new RunActivityReducer();
    reducer.push(toolSuccess([{ type: "text", text: "y".repeat(ACTIVITY_MAX_TOOL_DETAIL_BYTES + 5_000) }], "t1"));
    const output = singleTool(reducer).output ?? "";
    expect(output.endsWith("[…truncated]")).toBe(true);
    expect(output.length).toBeLessThan(ACTIVITY_MAX_TOOL_DETAIL_BYTES + 5_000);
  });
});

describe("describeToolCall", () => {
  it("says what a call does in one line: the command, the file, the pattern", () => {
    expect(describeToolCall("shell", { command: "npm test\n--workspace ui" })).toBe("$ npm test --workspace ui");
    expect(describeToolCall("bash", { command: "ls", timeout: 5000 })).toBe("$ ls");
    expect(describeToolCall("read", { path: "src/app.ts", offset: 10, limit: 20 })).toBe("src/app.ts");
    expect(describeToolCall("write", { path: "src/app.ts", content: "…" })).toBe("src/app.ts");
    expect(describeToolCall("edit", { filePath: "src/app.ts", oldString: "a", newString: "b" })).toBe("src/app.ts");
    expect(describeToolCall("grep", { pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(describeToolCall("grep", { pattern: "TODO" })).toBe("TODO");
    expect(describeToolCall("task", { description: "Explore the store", prompt: "…" })).toBe("Explore the store");
    expect(describeToolCall("webfetch", { url: "https://opencode.ai/docs/api" })).toBe("https://opencode.ai/docs/api");
  });

  it("describes a tool it does not know by its most telling argument, else by its input", () => {
    expect(describeToolCall("concord-run-tools_post_update", { message: "Halfway done." })).toBe("Halfway done.");
    expect(describeToolCall("something-new", { other: 1, more: "x" })).toBe('{"other":1,"more":"x"}');
    expect(describeToolCall("something-new", {})).toBe("");
    expect(describeToolCall("something-new", undefined)).toBe("");
  });
});

describe("RunActivityReducer — the rest of what a run says", () => {
  it("closes the live block and adds a line when the agent starts and when it finishes", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.execution.started", {}, "t1"));
    reducer.push(reasoningDelta("thinking", "t2"));
    reducer.push(frame("session.execution.succeeded", {}, "t3"));

    expect(reducer.getItems().map((item) => item.itemType)).toEqual(["event-line", "reasoning", "event-line"]);
    const lines = reducer.getItems().filter((item) => item.itemType === "event-line");
    expect(lines.map((line) => (line as { label: string }).label)).toEqual(["Agent started", "Agent finished"]);
  });

  it("shows a failure with its message, in the tone of a failure", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.execution.failed", { error: { type: "provider.quota", message: "Usage limit reached" } }, "t1"));
    reducer.push(frame("session.step.failed", { error: { type: "provider.overloaded", message: "Overloaded" } }, "t2"));
    reducer.push(frame("session.execution.interrupted", { reason: "user" }, "t3"));

    const lines = reducer.getItems() as { label: string; tone: string }[];
    expect(lines[0]).toMatchObject({ label: "Agent failed: Usage limit reached", tone: "error" });
    expect(lines[1]).toMatchObject({ label: "Model step failed: Overloaded", tone: "error" });
    expect(lines[2]).toMatchObject({ label: "Agent interrupted (user)", tone: "warn" });
  });

  it("says when a retry is scheduled and why a session is retrying", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.retry.scheduled", { assistantMessageID: MESSAGE, attempt: 2, at: 1796590900000, error: { message: "overloaded" } }, "t1"));
    reducer.push(frame("session.status", { status: { type: "retry", attempt: 2, message: "Rate limited", next: 1796590900000 } }, "t2"));
    reducer.push(frame("session.status", { status: { type: "busy" } }, "t3"));

    const items = reducer.getItems();
    expect((items[0] as { label: string }).label).toBe(`Retrying (attempt 2) at ${new Date(1796590900000).toLocaleTimeString(undefined, { hour12: false })}`);
    expect(items[1]).toMatchObject({ itemType: "session-status", label: "retrying (attempt 2): Rate limited" });
    expect(items[2]).toMatchObject({ itemType: "session-status", label: "busy" });
  });

  it("says what the agent asked permission for, and that the context was compacted", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("permission.asked", { id: "perm_1", action: "shell", resources: ["/bin/rm -rf build"], message: "May I?" }, "t1"));
    reducer.push(frame("permission.replied", { requestID: "perm_1", reply: "once" }, "t2"));
    reducer.push(frame("session.compaction.started", { reason: "auto" }, "t3"));
    reducer.push(frame("session.compaction.ended", { reason: "auto", text: "…" }, "t4"));

    const labels = (reducer.getItems() as { label: string }[]).map((item) => item.label);
    expect(labels).toEqual(["Permission requested: shell /bin/rm -rf build", "Permission once", "Compacting context…", "Context compacted"]);
  });

  it("turns a run.update frame into its own markdown item", () => {
    const reducer = new RunActivityReducer();
    reducer.push(textDelta("working", "t1"));
    reducer.push(frame("run.update", { message: "Halfway done.", updateId: "update-9" }, "t2"));

    expect(reducer.getItems().map((item) => item.itemType)).toEqual(["text", "run-update"]);
    const update = reducer.getItems()[1] as { updateId: string; message: string };
    expect(update.updateId).toBe("update-9");
    expect(update.message).toBe("Halfway done.");
  });

  it("drops the bookkeeping a turn is wrapped in", () => {
    const reducer = new RunActivityReducer();
    for (const kind of [
      "session.created",
      "session.renamed",
      "session.instructions.updated",
      "session.inbox.enqueued",
      "session.inbox.delivered",
      "session.usage.updated",
      "session.step.started",
      "session.step.first-token",
      "session.step.streamed",
      "session.step.ended",
      "session.tool.input.delta",
      "session.tool.progress",
      "session.message.content.updated",
    ]) {
      reducer.push(frame(kind, { assistantMessageID: MESSAGE, ordinal: 0, delta: "x" }, "t1"));
    }
    expect(reducer.getItems()).toEqual([]);
  });

  it("does not let bookkeeping close the block that is streaming", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("still ", "t1"));
    reducer.push(frame("session.usage.updated", { cost: 0, tokens: {} }, "t2"));
    reducer.push(reasoningDelta("thinking", "t3"));
    const block = singleStream(reducer);
    expect(block.text).toBe("still thinking");
    expect(block.streaming).toBe(true);
  });

  it("shows a kind it does not know by its name rather than dropping it", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.something.new", { assistantMessageID: MESSAGE }, "t1"));
    expect(reducer.getItems()).toEqual([
      { itemType: "event-line", key: "event-1", label: "session.something.new", tone: "info", at: "t1" },
    ]);
  });

  it("ignores a stream frame that names no message block", () => {
    const reducer = new RunActivityReducer();
    reducer.push(frame("session.reasoning.delta", { delta: "orphan" }, "t1"));
    reducer.push(frame("session.text.ended", { text: "orphan" }, "t2"));
    expect(reducer.getItems()).toEqual([]);
  });
});

describe("RunActivityReducer — pruning", () => {
  function updateFrame(updateId: string, at: string): RunActivityFrame {
    return frame("run.update", { message: `update ${updateId}`, updateId }, at);
  }

  it("keeps at most ACTIVITY_MAX_ITEMS items, dropping the oldest", () => {
    const reducer = new RunActivityReducer();
    for (let i = 0; i < ACTIVITY_MAX_ITEMS + 5; i++) {
      reducer.push(updateFrame(`u-${i}`, `t${i}`));
    }
    const items = reducer.getItems();
    expect(items).toHaveLength(ACTIVITY_MAX_ITEMS);
    const first = items[0] as { updateId: string };
    expect(first.updateId).toBe("u-5");
  });

  it("forgets a live block it pruned, so a later delta of it starts a fresh block", () => {
    const reducer = new RunActivityReducer();
    reducer.push(reasoningDelta("old", "t0"));
    for (let i = 0; i < ACTIVITY_MAX_ITEMS; i++) {
      reducer.push(updateFrame(`u-${i}`, `t${i}`));
    }
    expect(reducer.getItems().some((item: ActivityItem) => item.itemType === "reasoning")).toBe(false);

    reducer.push(reasoningDelta(" again", "t1"));
    const block = singleStream(reducer);
    expect(block.text).toBe(" again");
    expect(block.streaming).toBe(true);
    // The block is the newest item now, not the oldest.
    expect(reducer.getItems()[reducer.getItems().length - 1]).toBe(block);
  });
});
