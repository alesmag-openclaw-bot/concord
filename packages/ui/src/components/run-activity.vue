<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";

import type { ActivityItem } from "../infra/run-activity-reducer";
import ActivityTime from "./activity-time.vue";
import MarkdownContent from "./markdown-content.vue";
import RunActivityTool from "./run-activity-tool.vue";

const props = defineProps<{
  items: ActivityItem[];
}>();

// Thinking is shown as it streams; a reader who wants the feed shorter folds
// a block away by its key.
const foldedReasoning = ref<Set<string>>(new Set());

// The feed follows its end while the reader is at the bottom of the page, and
// stops the moment they scroll up to read something earlier.
const following = ref(true);
const root = ref<HTMLElement | null>(null);

// How far from the bottom a reader may sit and still be followed.
const FOLLOW_SLACK_PX = 80;

let scrollParent: HTMLElement | null = null;
let growthObserver: ResizeObserver | null = null;

function toggleReasoning(key: string): void {
  const next = new Set(foldedReasoning.value);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  foldedReasoning.value = next;
}

function trackScroll(): void {
  following.value = isAtBottom(scrollParent ?? document.documentElement);
}

// Keeps the end of the feed in view. A feed that is not on screen — its
// section is closed — has no end to keep in view.
function follow(): void {
  const element = root.value;
  if (!following.value || element === null || element.getClientRects().length === 0) {
    return;
  }
  if (scrollParent === null) {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return;
  }
  scrollParent.scrollTop = scrollParent.scrollHeight;
}

function isAtBottom(container: HTMLElement): boolean {
  return container.scrollHeight - container.scrollTop - container.clientHeight <= FOLLOW_SLACK_PX;
}

// The element the feed scrolls with: the nearest ancestor that scrolls on its
// own, or none when the page itself is what scrolls.
function findScrollParent(element: HTMLElement): HTMLElement | null {
  let ancestor = element.parentElement;
  while (ancestor !== null) {
    const overflowY = window.getComputedStyle(ancestor).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") {
      return ancestor;
    }
    ancestor = ancestor.parentElement;
  }
  return null;
}

// A stream block nobody can read yet — one that has ended with no text —
// takes no room.
function isVisible(item: ActivityItem): boolean {
  if ((item.itemType === "text" || item.itemType === "reasoning") && item.text.length === 0 && !item.streaming) {
    return false;
  }
  return true;
}

onMounted(() => {
  if (root.value === null) {
    return;
  }
  scrollParent = findScrollParent(root.value);
  if (scrollParent !== null) {
    scrollParent.addEventListener("scroll", trackScroll, { passive: true });
  } else {
    window.addEventListener("scroll", trackScroll, { passive: true });
  }
  // Every growth of the feed — a new line, a longer block, the section being
  // opened — is a moment to keep its end in view.
  if (typeof ResizeObserver !== "undefined") {
    growthObserver = new ResizeObserver(() => follow());
    growthObserver.observe(root.value);
  }
});

onUnmounted(() => {
  growthObserver?.disconnect();
  if (scrollParent !== null) {
    scrollParent.removeEventListener("scroll", trackScroll);
  } else {
    window.removeEventListener("scroll", trackScroll);
  }
});
</script>

<template>
  <div ref="root" class="space-y-2">
    <template v-for="item in items" :key="item.key">
      <!-- What the model says -->
      <div v-if="item.itemType === 'text' && isVisible(item)" data-activity-entry class="flex items-start gap-2">
        <ActivityTime :at="item.at" />
        <div class="min-w-0 flex-1 whitespace-pre-wrap break-words rounded-lg bg-primary/5 px-3 py-2 text-sm text-text">
          {{ item.text }}<span
            v-if="item.streaming"
            data-streaming-caret
            class="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-primary align-middle"
            aria-hidden="true"
          ></span>
        </div>
      </div>

      <!-- What the model thinks, as it streams -->
      <div v-else-if="item.itemType === 'reasoning' && isVisible(item)" data-activity-entry class="flex items-start gap-2">
        <ActivityTime :at="item.at" />
        <div class="min-w-0 flex-1 border-l-2 border-border py-0.5 pl-3">
          <button
            class="cursor-pointer font-heading text-xs text-text-muted hover:text-text"
            @click="toggleReasoning(item.key)"
          >
            {{ foldedReasoning.has(item.key) ? "Show thinking" : "Hide thinking" }}
          </button>
          <p v-if="!foldedReasoning.has(item.key)" class="whitespace-pre-wrap break-words text-sm text-text/75">
            {{ item.text }}<span
              v-if="item.streaming"
              data-streaming-caret
            class="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-primary align-middle"
              aria-hidden="true"
            ></span>
          </p>
        </div>
      </div>

      <!-- A tool call: what it does, how it stands, what it returned -->
      <RunActivityTool v-else-if="item.itemType === 'tool'" :item="item" />

      <!-- Posted update (markdown) -->
      <div v-else-if="item.itemType === 'run-update'" data-activity-entry class="flex items-start gap-2">
        <ActivityTime :at="item.at" />
        <div class="min-w-0 flex-1 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-text">
          <MarkdownContent :markdown="item.message" />
        </div>
      </div>

      <!-- Session status marker -->
      <div v-else-if="item.itemType === 'session-status'" data-activity-entry class="flex items-center gap-2">
        <ActivityTime :at="item.at" />
        <span
          class="rounded-full px-2 py-0.5 text-xs font-medium"
          :class="{
            'bg-blue-100 text-blue-800': item.label === 'busy',
            'bg-gray-100 text-gray-600': item.label === 'idle',
            'bg-orange-100 text-orange-800': !item.label.startsWith('busy') && !item.label.startsWith('idle'),
          }"
        >{{ item.label }}</span>
      </div>

      <!-- One line about the run: started, finished, retrying, a failure -->
      <div v-else-if="item.itemType === 'event-line'" data-activity-entry class="flex items-start gap-2">
        <ActivityTime :at="item.at" />
        <span
          class="min-w-0 flex-1 break-words text-xs"
          :class="{
            'text-text-muted': item.tone === 'info',
            'text-orange-700': item.tone === 'warn',
            'text-error': item.tone === 'error',
          }"
        >{{ item.label }}</span>
      </div>
    </template>
  </div>
</template>
