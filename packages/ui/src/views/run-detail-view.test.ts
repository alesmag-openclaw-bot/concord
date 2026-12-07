import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { createPinia } from "pinia";

import type { RunDto } from "../infra/types";
import RunDetailView from "./run-detail-view.vue";

// The store as the run page reads it, keeping track of what it is
// subscribed to the way the real one does.
const { apiMock, storeMock } = vi.hoisted(() => {
  const subscribed = new Set<string>();
  return {
    apiMock: { getRun: vi.fn(), loadRunForms: vi.fn(), loadRunUpdates: vi.fn() },
    storeMock: {
      connectStream: vi.fn(),
      loadRunForms: vi.fn(),
      loadRunUpdates: vi.fn(),
      subscribeToRunActivity: vi.fn((runId: string) => {
        subscribed.add(runId);
      }),
      unsubscribeFromRunActivity: vi.fn((runId: string) => {
        subscribed.delete(runId);
      }),
      isSubscribedToRunActivity: vi.fn((runId: string) => subscribed.has(runId)),
      isAborting: vi.fn(() => false),
      isRestarting: vi.fn(() => false),
      runs: [],
      forms: {},
      restartedAs: {},
      activityItems: {},
      runUpdates: {},
    },
  };
});

const retainedActivity = [
  { itemType: "event-line", key: "event-1", label: "Agent finished", tone: "info", at: "2026-12-06T21:01:43.849Z" },
];

vi.mock("../infra/api-client", () => ({
  ApiClient: class {
    public getRun = apiMock.getRun;
  },
}));

vi.mock("../stores/use-concord-store", () => ({
  useConcordStore: () => storeMock,
}));

function run(state: RunDto["state"]): RunDto {
  return {
    id: "run-1",
    consumerId: "reviewer",
    state,
    failure: null,
    startedAt: "2026-12-06T21:01:23.172Z",
    finishedAt: null,
    quotaWait: null,
    event: {
      id: "event-1",
      producerId: "github-pr",
      producerEventId: "x",
      datetime: "2026-12-06T21:01:23.172Z",
      type: "pr.tests_succeeded",
      payload: {},
      muted: false,
    },
  };
}

// Every page a test mounts, so none outlives it: a page left mounted would
// answer events meant for a later one.
const mounted: ReturnType<typeof mount>[] = [];

async function mountRun(state: RunDto["state"]): Promise<{ wrapper: ReturnType<typeof mount>; router: Router }> {
  apiMock.getRun.mockResolvedValue(run(state));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "runs", component: { template: "<div />" } },
      { path: "/runs/:id", name: "run-detail", component: RunDetailView, props: true },
    ],
  });
  await router.push("/runs/run-1");
  const wrapper = mount(RunDetailView, {
    props: { id: "run-1" },
    global: { plugins: [router, createPinia()] },
  });
  mounted.push(wrapper);
  await router.isReady();
  await flushPromises();
  return { wrapper, router };
}

describe("RunDetailView — the Activity section", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeMock.activityItems = {};
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) {
      wrapper.unmount();
    }
  });

  it("is open and streaming from the start for a run that is working", async () => {
    const { wrapper } = await mountRun("RUNNING");

    const section = wrapper.find("details");
    expect(section.exists()).toBe(true);
    expect(section.attributes("open")).toBeDefined();
    expect(storeMock.subscribeToRunActivity).toHaveBeenCalledWith("run-1");
    expect(wrapper.text()).toContain("Streaming");
  });

  it("is open as well for a run waiting for an answer, since the agent is still at it", async () => {
    const { wrapper } = await mountRun("PENDING_INPUT");

    expect(wrapper.find("details").attributes("open")).toBeDefined();
    expect(storeMock.subscribeToRunActivity).toHaveBeenCalledWith("run-1");
  });

  it("stays closed for a run that is over, and for one waiting for a window or for quota", async () => {
    storeMock.activityItems = { "run-1": retainedActivity };
    for (const state of ["SUCCEEDED", "FAILED", "ABORTED", "WAIT_FOR_OFFPEAK", "WAIT_FOR_QUOTA"] as const) {
      storeMock.subscribeToRunActivity.mockClear();
      const { wrapper } = await mountRun(state);
      const section = wrapper.find("details");
      expect(section.exists(), state).toBe(true);
      expect(section.attributes("open"), state).toBeUndefined();
      expect(storeMock.subscribeToRunActivity, state).not.toHaveBeenCalled();
    }
  });

  it("closes and stops streaming when the reader folds it away", async () => {
    const { wrapper } = await mountRun("RUNNING");

    const section = wrapper.find("details");
    (section.element as HTMLDetailsElement).open = false;
    await section.trigger("toggle");

    expect(section.attributes("open")).toBeUndefined();
    expect(storeMock.unsubscribeFromRunActivity).toHaveBeenCalledWith("run-1");
  });
});
