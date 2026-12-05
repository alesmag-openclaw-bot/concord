<script setup lang="ts">
import type { ProducerDto } from "../infra/types";
import ToggleSwitch from "../design-system/toggle-switch.vue";

const props = defineProps<{
  producer: ProducerDto;
}>();

const emit = defineEmits<{
  (event: "toggle", id: string, enabled: boolean): void;
  (event: "toggleOffPeak", id: string, offPeakOnly: boolean): void;
}>();

function handleToggle(enabled: boolean): void {
  emit("toggle", props.producer.id, enabled);
}

function handleOffPeakToggle(offPeakOnly: boolean): void {
  emit("toggleOffPeak", props.producer.id, offPeakOnly);
}
</script>

<template>
  <div class="rounded-xl border border-border bg-surface p-4">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0 flex-1">
        <p class="font-heading text-xs font-medium uppercase tracking-wider text-text-muted">Producer</p>
        <p class="mt-0.5 break-all font-mono text-xs text-text">{{ producer.id }}</p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <span class="text-xs text-text-muted">
          {{ producer.enabled ? "Enabled" : (producer.disableable ? "Disabled" : "Always on") }}
        </span>
        <ToggleSwitch
          v-if="producer.disableable"
          :model-value="producer.enabled"
          label="Toggle producer enabled"
          @update:model-value="handleToggle"
        />
      </div>
    </div>
    <div class="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3">
      <div class="min-w-0 flex-1">
        <p class="font-text text-sm text-text">Off peak only</p>
        <p class="font-text text-xs text-text-muted">Run only during off-peak hours</p>
      </div>
      <ToggleSwitch
        v-if="producer.disableable"
        :model-value="producer.offPeakOnly"
        label="Toggle producer off peak only"
        @update:model-value="handleOffPeakToggle"
      />
      <span v-else class="shrink-0 text-sm text-text-muted">Always on</span>
    </div>
  </div>
</template>
