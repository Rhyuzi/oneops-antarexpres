<script setup lang="ts">
/**
 * The chosen file before it is processed: source badge (Sumber: Data Warrior /
 * Komputer Lokal), name, size (+ folder for Data Warrior) and quick switches.
 */
import { computed } from 'vue'
import { Database, HardDrive } from 'lucide-vue-next'
import { t } from '../../i18n'
import { authStore } from '../../stores/auth'
import { formatBytes } from '../../lib/storageApi'
import type { PickedFile } from '../../lib/dataWarriorSource'

const props = withDefaults(defineProps<{ picked: PickedFile; busy?: boolean; switches?: boolean }>(), { busy: false, switches: true })
const emit = defineEmits<{ (e: 'switch-local'): void; (e: 'switch-dw'): void }>()

const isDw = computed(() => props.picked.source === 'data_warrior')
const canDw = computed(() => authStore.can('data_warrior.view'))
</script>

<template>
  <div class="min-w-0 rounded-xl border px-3 py-2" :class="isDw ? 'border-brand-200 bg-brand-50/60' : 'border-slate-200 bg-slate-50'" data-testid="upload-summary" :data-source="picked.source">
    <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span
        class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
        :class="isDw ? 'bg-brand-700 text-white' : 'bg-slate-700 text-white'"
        data-testid="upload-source-badge"
      >
        <Database v-if="isDw" :size="12" /><HardDrive v-else :size="12" />
        {{ t('upload.badge', { source: isDw ? t('upload.sourceDw') : t('upload.sourceLocal') }) }}
      </span>
      <template v-if="switches">
        <button v-if="isDw" type="button" class="text-xs font-semibold text-brand-700 hover:underline disabled:opacity-50" :disabled="busy" data-testid="upload-switch-local" @click="emit('switch-local')">
          {{ t('upload.switchLocal') }}
        </button>
        <button v-else-if="canDw" type="button" class="text-xs font-semibold text-brand-700 hover:underline disabled:opacity-50" :disabled="busy" data-testid="upload-switch-dw" @click="emit('switch-dw')">
          {{ t('upload.switchDw') }}
        </button>
      </template>
    </div>
    <p class="mt-1 truncate text-sm font-medium text-slate-800" :title="picked.name" data-testid="upload-summary-name">{{ picked.name }}</p>
    <p class="truncate text-xs text-slate-500">{{ formatBytes(picked.size) }}<template v-if="picked.dw"> · {{ picked.dw.folderPath }}</template></p>
  </div>
</template>
