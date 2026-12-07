<script setup lang="ts">
import { computed } from "vue";

import { formatMilliseconds, formatTimeOfDay } from "../infra/format";

const props = defineProps<{
  at: string;
}>();

// The time of a line of the feed. A narrow screen has no room for the
// milliseconds and shows the second only.
const timeOfDay = computed<string>(() => formatTimeOfDay(props.at));
const milliseconds = computed<string>(() => formatMilliseconds(props.at));
</script>

<template>
  <span class="w-16 shrink-0 pt-0.5 text-right font-mono text-xs text-text-muted sm:w-24">
    <time :datetime="at">{{ timeOfDay }}<span class="hidden sm:inline">.{{ milliseconds }}</span></time>
  </span>
</template>
