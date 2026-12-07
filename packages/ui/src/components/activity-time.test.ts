import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";

import ActivityTime from "./activity-time.vue";

const AT = "2026-12-06T21:01:24.192Z";

describe("ActivityTime", () => {
  it("shows the time of day with its milliseconds, as the instant it was given", () => {
    const wrapper = mount(ActivityTime, { props: { at: AT } });

    const time = wrapper.find("time");
    expect(time.attributes("datetime")).toBe(AT);
    const date = new Date(AT);
    expect(time.text()).toBe(`${date.toLocaleTimeString(undefined, { hour12: false })}.192`);
    // The milliseconds are what a narrow screen leaves out.
    expect(wrapper.find("span.hidden").text()).toBe(".192");
  });
});
