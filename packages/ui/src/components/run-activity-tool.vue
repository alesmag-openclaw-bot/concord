<script setup lang="ts">
import { computed, ref } from "vue";

import type { ToolActivityItem } from "../infra/run-activity-reducer";
import ActivityTime from "./activity-time.vue";

const props = defineProps<{
  item: ToolActivityItem;
}>();

// Lines of a tool's result shown under the card's line, so a reader sees what
// a call returned without opening it.
const PREVIEW_LINES = 2;

// The input and the output are put in the DOM only once opened: a file read
// or a test run is more text than a feed needs for every call made.
const expanded = ref(false);

const preview = computed<string>(() => previewLines(props.item.output));
const inputText = computed<string>(() => formattedInput(props.item.input));
const hasDetails = computed<boolean>(() => inputText.value.length > 0 || (props.item.output ?? "").length > 0);
const statusLabel = computed<string>(() => {
  switch (props.item.status) {
    case "pending":
      return "writing";
    case "running":
      return "running";
    case "completed":
      return "done";
    case "error":
      return "failed";
    default:
      return props.item.status;
  }
});

function previewLines(output: string | null): string {
  if (output === null) {
    return "";
  }
  return output.split("\n").slice(0, PREVIEW_LINES).join("\n");
}

function formattedInput(input: unknown): string {
  if (typeof input !== "object" || input === null || Object.keys(input).length === 0) {
    return "";
  }
  return JSON.stringify(input, null, 2);
}

function toggleDetails(): void {
  expanded.value = !expanded.value;
}
</script>

<template>
  <div data-activity-entry class="flex items-start gap-2">
    <ActivityTime :at="item.at" />
    <div class="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2">
      <!-- On a narrow screen the line wraps: the call and its state first,
           what it does below; from sm on it is one line. -->
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span class="shrink-0 rounded bg-background px-1.5 py-0.5 font-mono text-xs font-medium text-text">{{ item.toolName }}</span>
        <span class="order-last basis-full break-words py-0.5 font-mono text-xs text-text sm:order-none sm:min-w-0 sm:flex-1 sm:basis-0">{{ item.summary }}</span>
        <span
          class="ml-auto shrink-0 rounded px-1.5 py-0.5 text-xs font-medium sm:ml-0"
          :class="{
            'bg-yellow-100 text-yellow-800': item.status === 'pending',
            'bg-blue-100 text-blue-800': item.status === 'running',
            'bg-green-100 text-green-800': item.status === 'completed',
            'bg-red-100 text-red-800': item.status === 'error',
          }"
        >{{ statusLabel }}</span>
      </div>
      <p v-if="item.error !== null" class="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-error">{{ item.error }}</p>
      <p v-else-if="preview.length > 0" class="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-text-muted">{{ preview }}</p>
      <button
        v-if="hasDetails"
        class="mt-1 cursor-pointer font-heading text-xs text-text-muted hover:text-text"
        @click="toggleDetails"
      >
        {{ expanded ? "Hide input and output" : "Show input and output" }}
      </button>
      <div v-if="expanded">
        <pre v-if="inputText.length > 0" class="mt-2 overflow-x-auto rounded bg-background p-2 font-mono text-xs text-text-muted">{{ inputText }}</pre>
        <pre v-if="item.output !== null" class="mt-2 overflow-x-auto rounded bg-background p-2 font-mono text-xs text-text">{{ item.output }}</pre>
      </div>
    </div>
  </div>
</template>
