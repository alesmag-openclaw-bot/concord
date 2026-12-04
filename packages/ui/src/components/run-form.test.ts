import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import RunForm from "./run-form.vue";
import type { RunFormDto } from "../infra/types";

function makeForm(overrides: Partial<RunFormDto> = {}): RunFormDto {
  return {
    id: "form-1",
    runId: "run-1",
    consumerId: "c-1",
    round: 1,
    status: "PENDING",
    prompt: "Which layout should the hub use?",
    context: "## Findings\nTwo mock variants were rendered headlessly.",
    fields: [
      { key: "plan", label: "Layout", inputType: "select", options: ["A", "B"], allowOther: false, defaultValue: "A" },
    ],
    images: [
      { label: "Option A — two-pane layout", dataUrl: "data:image/png;base64,AAAA" },
      { label: "Option B — single column", dataUrl: "data:image/png;base64,BBBB" },
    ],
    answers: null,
    createdAt: "2026-12-02T10:00:00.000Z",
    answeredAt: null,
    ...overrides,
  };
}

describe("run-form.vue", () => {
  it("renders every attached image with its caption between the context and the prompt", () => {
    const wrapper = mount(RunForm, {
      props: { form: makeForm(), submitting: false },
      global: { stubs: { FormFields: true } },
    });

    const images = wrapper.findAll("img");
    expect(images).toHaveLength(2);
    expect(images[0].attributes("src")).toBe("data:image/png;base64,AAAA");
    expect(images[1].attributes("src")).toBe("data:image/png;base64,BBBB");

    const captions = wrapper.findAll("figcaption");
    expect(captions).toHaveLength(2);
    expect(captions[0].text()).toBe("Option A — two-pane layout");
    expect(captions[1].text()).toBe("Option B — single column");

    // Order: context block, then images, then the prompt.
    const html = wrapper.html();
    const contextAt = html.indexOf("Findings");
    const imageAt = html.indexOf("data:image/png;base64,AAAA");
    const promptAt = html.indexOf("Which layout should the hub use?");
    expect(contextAt).toBeGreaterThan(-1);
    expect(imageAt).toBeGreaterThan(contextAt);
    expect(promptAt).toBeGreaterThan(imageAt);
  });

  it("uses the label as the image alt text and falls back when the label is empty", () => {
    const wrapper = mount(RunForm, {
      props: {
        form: makeForm({ images: [{ label: "", dataUrl: "data:image/png;base64,AAAA" }] }),
        submitting: false,
      },
      global: { stubs: { FormFields: true } },
    });

    const image = wrapper.find("img");
    expect(image.attributes("alt")).toBe("form image 1");
    expect(wrapper.findAll("figcaption")).toHaveLength(0);
  });

  it("renders no image elements when the form carries no images", () => {
    const wrapper = mount(RunForm, {
      props: { form: makeForm({ images: [] }), submitting: false },
      global: { stubs: { FormFields: true } },
    });

    expect(wrapper.findAll("figure")).toHaveLength(0);
    expect(wrapper.text()).toContain("Which layout should the hub use?");
  });
});
