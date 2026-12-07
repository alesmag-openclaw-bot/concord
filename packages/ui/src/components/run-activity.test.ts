import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";

import { ACTIVITY_MAX_TOOL_DETAIL_BYTES, RunActivityReducer, type ActivityItem } from "../infra/run-activity-reducer";
import type { RunActivityFrame } from "../infra/types";
import RunActivity from "./run-activity.vue";

// Frames shaped as the OpenCode 2.x session events reach the dashboard.
const SESSION = "ses_db2d6b4aeffe1n5GIKUuMkpIIb";
const MESSAGE = "msg_24d29514f001IkRZudm6581uQ8";

function frame(kind: string, data: Record<string, unknown>, at: string): RunActivityFrame {
  return {
    runId: "run-1",
    consumerId: "reviewer",
    sessionId: SESSION,
    kind,
    payload: { sessionID: SESSION, ...data },
    at,
  };
}

function reduced(frames: RunActivityFrame[]): ActivityItem[] {
  const reducer = new RunActivityReducer();
  for (const item of frames) {
    reducer.push(item);
  }
  return reducer.getItems();
}

function mountFeed(frames: RunActivityFrame[]) {
  return mount(RunActivity, { props: { items: reduced(frames) } });
}

// The blocks and cards of the feed, in order, each as the text it shows.
function entries(wrapper: ReturnType<typeof mountFeed>): string[] {
  return wrapper.findAll("[data-activity-entry]").map((entry) => entry.text().replace(/\s+/g, " "));
}

const reasoningStream = [
  frame("session.reasoning.started", { assistantMessageID: MESSAGE, ordinal: 0 }, "2026-12-06T21:01:26.039Z"),
  frame("session.reasoning.delta", { assistantMessageID: MESSAGE, ordinal: 0, delta: "The user wants " }, "2026-12-06T21:01:26.139Z"),
  frame("session.reasoning.delta", { assistantMessageID: MESSAGE, ordinal: 0, delta: "a shell command run." }, "2026-12-06T21:01:26.239Z"),
];

describe("RunActivity — the thinking the model streams", () => {
  it("shows the reasoning as one piece of text that grows, with no click needed to read it", () => {
    const wrapper = mountFeed(reasoningStream);

    const block = wrapper.find("[data-activity-entry]");
    expect(block.text()).toContain("The user wants a shell command run.");
    // It is on the page, not behind a control: the text sits in the paragraph.
    expect(block.find("p").text()).toContain("The user wants a shell command run.");
  });

  it("marks the block that is still streaming and unmarks it once it ended", () => {
    const streaming = mountFeed(reasoningStream);
    expect(streaming.find("[data-streaming-caret]").exists()).toBe(true);

    const ended = mountFeed([
      ...reasoningStream,
      frame("session.reasoning.ended", { assistantMessageID: MESSAGE, ordinal: 0, text: "The user wants a shell command run." }, "2026-12-06T21:01:30.425Z"),
    ]);
    expect(ended.find("[data-streaming-caret]").exists()).toBe(false);
    expect(ended.text()).toContain("The user wants a shell command run.");
  });

  it("folds a thinking block away on request and shows it again", async () => {
    const wrapper = mountFeed(reasoningStream);
    expect(wrapper.find("p").exists()).toBe(true);

    const toggle = wrapper.findAll("button").find((button) => button.text() === "Hide thinking");
    expect(toggle).toBeDefined();
    await toggle!.trigger("click");
    expect(wrapper.find("p").exists()).toBe(false);

    await wrapper.findAll("button").find((button) => button.text() === "Show thinking")!.trigger("click");
    expect(wrapper.find("p").text()).toContain("The user wants a shell command run.");
  });

  it("shows what the model says as a message of its own, apart from its thinking", () => {
    const wrapper = mountFeed([
      ...reasoningStream,
      frame("session.text.started", { assistantMessageID: "msg_final", ordinal: 0 }, "2026-12-06T21:01:43.427Z"),
      frame("session.text.delta", { assistantMessageID: "msg_final", ordinal: 0, delta: "done" }, "2026-12-06T21:01:43.536Z"),
      frame("session.text.ended", { assistantMessageID: "msg_final", ordinal: 0, text: "done" }, "2026-12-06T21:01:43.848Z"),
    ]);

    const texts = entries(wrapper);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("The user wants a shell command run.");
    expect(texts[1]).toContain("done");
  });
});

describe("RunActivity — tool calls", () => {
  const shellCall = [
    frame("session.tool.input.started", { assistantMessageID: MESSAGE, id: "call_shell", name: "shell" }, "2026-12-06T21:01:30.337Z"),
    frame("session.tool.input.ended", { assistantMessageID: MESSAGE, id: "call_shell", text: "{\"command\":\"echo capture-check\"}" }, "2026-12-06T21:01:30.425Z"),
    frame("session.tool.called", { assistantMessageID: MESSAGE, id: "call_shell", input: { command: "echo capture-check" }, executed: false }, "2026-12-06T21:01:30.425Z"),
  ];

  it("shows the command a call runs and that it is running", () => {
    const wrapper = mountFeed(shellCall);

    const text = entries(wrapper)[0];
    expect(text).toContain("shell");
    expect(text).toContain("$ echo capture-check");
    expect(text).toContain("running");
  });

  it("shows a finished call as done with a preview of what it returned, and the whole of it on request", async () => {
    const wrapper = mountFeed([
      ...shellCall,
      frame("session.tool.success", { assistantMessageID: MESSAGE, id: "call_shell", content: [{ type: "text", text: "capture-check\nsecond line\nthird line" }], executed: false }, "2026-12-06T21:01:30.549Z"),
    ]);

    const text = entries(wrapper)[0];
    expect(text).toContain("done");
    expect(text).toContain("capture-check");
    expect(text).toContain("second line");
    expect(text).not.toContain("third line");
    // The input is in the page only once asked for.
    expect(wrapper.text()).not.toContain("\"command\"");

    await wrapper.findAll("button").find((button) => button.text() === "Show input and output")!.trigger("click");
    expect(wrapper.text()).toContain("\"command\": \"echo capture-check\"");
    expect(wrapper.text()).toContain("third line");
  });

  it("shows the file a call reads and writes", () => {
    const wrapper = mountFeed([
      frame("session.tool.called", { assistantMessageID: MESSAGE, id: "call_read", input: { path: "notes.txt" }, executed: false }, "2026-12-06T21:01:31.000Z"),
      frame("session.tool.success", { assistantMessageID: MESSAGE, id: "call_read", content: [{ type: "text", text: "Read file notes.txt, lines 1-1\n1: hello" }], executed: false }, "2026-12-06T21:01:31.100Z"),
      frame("session.tool.called", { assistantMessageID: MESSAGE, id: "call_write", input: { path: "notes.txt", content: "hello\n" }, executed: false }, "2026-12-06T21:01:32.000Z"),
      frame("session.tool.success", { assistantMessageID: MESSAGE, id: "call_write", content: [{ type: "text", text: "Created file successfully: notes.txt" }], executed: false }, "2026-12-06T21:01:32.100Z"),
    ]);

    const texts = entries(wrapper);
    expect(texts[0]).toContain("notes.txt");
    expect(texts[0]).toContain("1: hello");
    expect(texts[1]).toContain("notes.txt");
    expect(texts[1]).toContain("Created file successfully: notes.txt");
  });

  it("shows a failed call with the reason the server gave", () => {
    const wrapper = mountFeed([
      frame("session.tool.called", { assistantMessageID: MESSAGE, id: "call_missing", input: { path: "notes.txt" }, executed: false }, "2026-12-06T21:01:34.000Z"),
      frame("session.tool.failed", { assistantMessageID: MESSAGE, id: "call_missing", error: { type: "tool.execution", message: "File not found: notes.txt" }, executed: false }, "2026-12-06T21:01:34.705Z"),
    ]);

    const text = entries(wrapper)[0];
    expect(text).toContain("failed");
    expect(text).toContain("File not found: notes.txt");
  });

  it("keeps the whole of a long result out of the page until it is asked for", async () => {
    const output = "line\n".repeat(20) + "THE END";
    const wrapper = mountFeed([
      frame("session.tool.success", { assistantMessageID: MESSAGE, id: "call_long", content: [{ type: "text", text: output }], executed: false }, "2026-12-06T21:01:30.549Z"),
    ]);
    expect(wrapper.text()).not.toContain("THE END");

    await wrapper.findAll("button").find((button) => button.text() === "Show input and output")!.trigger("click");
    expect(wrapper.text()).toContain("THE END");
    expect(ACTIVITY_MAX_TOOL_DETAIL_BYTES).toBeGreaterThan(output.length);
  });
});

describe("RunActivity — the lines around the work", () => {
  it("shows when the agent started and finished around what it did", () => {
    const wrapper = mountFeed([
      frame("session.execution.started", {}, "2026-12-06T21:01:23.172Z"),
      ...reasoningStream.slice(1),
      frame("session.execution.succeeded", {}, "2026-12-06T21:01:43.849Z"),
    ]);

    const texts = entries(wrapper);
    expect(texts[0]).toContain("Agent started");
    expect(texts[1]).toContain("The user wants a shell command run.");
    expect(texts[2]).toContain("Agent finished");
  });

  it("shows a failure in the color of one", () => {
    const wrapper = mountFeed([
      frame("session.execution.failed", { error: { type: "provider.quota", message: "Usage limit reached for 5 hour" } }, "2026-12-06T21:01:23.172Z"),
    ]);

    const line = wrapper.find("[data-activity-entry] span.text-error");
    expect(line.exists()).toBe(true);
    expect(line.text()).toContain("Agent failed: Usage limit reached for 5 hour");
  });

  it("renders an update the agent posted as markdown", () => {
    const wrapper = mountFeed([frame("run.update", { message: "Halfway **done**.", updateId: "update-9" }, "2026-12-06T21:01:24.000Z")]);

    expect(wrapper.find("[data-activity-entry] strong").text()).toBe("done");
  });
});
