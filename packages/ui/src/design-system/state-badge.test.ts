import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import StateBadge from "./state-badge.vue";
import type { RunState } from "../infra/types";

describe("StateBadge", () => {
  it("names the state it is given", () => {
    const wrapper = mount(StateBadge, { props: { state: "WAIT_FOR_QUOTA" as RunState } });
    expect(wrapper.text()).toBe("WAIT_FOR_QUOTA");
  });

  it("marks a run waiting for quota as waiting, with a pulsing dot and its own colour", () => {
    const waiting = mount(StateBadge, { props: { state: "WAIT_FOR_QUOTA" as RunState } });
    expect(waiting.find("span.animate-pulse.bg-teal-500").exists()).toBe(true);
    expect(waiting.classes()).toContain("text-teal-700");

    // A finished run has no dot, and the other states keep their own colour.
    const finished = mount(StateBadge, { props: { state: "SUCCEEDED" as RunState } });
    expect(finished.find("span.animate-pulse").exists()).toBe(false);
    const parkedOffPeak = mount(StateBadge, { props: { state: "WAIT_FOR_OFFPEAK" as RunState } });
    expect(parkedOffPeak.classes()).toContain("text-amber-600");
  });

  it("gives every run state its badge", () => {
    const states: RunState[] = [
      "NOT_STARTED", "RUNNING", "SUCCEEDED", "FAILED", "ABORTED", "TIMED_OUT", "WAIT_FOR_OFFPEAK", "WAIT_FOR_QUOTA", "PENDING_INPUT", "SUPERSEDED",
    ];
    for (const state of states) {
      expect(mount(StateBadge, { props: { state } }).text()).toBe(state);
    }
  });
});
