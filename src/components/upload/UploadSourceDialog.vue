<script setup lang="ts">
/**
 * Upload modal, opened by every upload button:
 *  step "choose"  two cards — Komputer Lokal (opens the browser file dialog;
 *                 a file can also be dropped on the card) / Data Warrior;
 *  step "dw"      the Data Warrior file manager in the same modal (back arrow =
 *                 choose; its footer has Batal = close and a quick switch to
 *                 Komputer Lokal, which emits `local` like the card).
 * Emits `local` (the parent opens its file input inside this click), `file`
 * (a dropped local file), `dw` (the chosen Data Warrior file) and `close`.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowLeft, Database, HardDrive, UploadCloud, X } from 'lucide-vue-next'
import { t } from '../../i18n'
import { authStore } from '../../stores/auth'
import DataWarriorPicker from './DataWarriorPicker.vue'
import { extLabel, type DwFile } from '../../lib/dataWarriorSource'

const props = withDefaults(defineProps<{ exts: string[]; maxMb?: number | null; title?: string; startDw?: boolean }>(), { maxMb: null, title: '', startDw: false })
const emit = defineEmits<{ (e: 'local'): void; (e: 'file', file: File): void; (e: 'dw', file: DwFile): void; (e: 'close'): void }>()

const canDw = authStore.can('data_warrior.view')
const step = ref<'choose' | 'dw'>(props.startDw && canDw ? 'dw' : 'choose')
const dragging = ref(false)

function onDrop(e: DragEvent): void {
  dragging.value = false
  const f = e.dataTransfer?.files?.[0]
  if (f) emit('file', f)
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => document.addEventListener('keydown', onKey))
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-[70] flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
      <div
        class="flex max-h-[92vh] w-full flex-col rounded-2xl bg-white shadow-2xl transition-[max-width]"
        :class="step === 'dw' ? 'max-w-4xl' : 'max-w-xl'"
        role="dialog"
        aria-modal="true"
        :aria-label="step === 'dw' ? t('upload.pickerTitle') : t('upload.sourceMenu')"
        data-testid="upload-source-dialog"
      >
        <div class="flex items-center gap-2 border-b border-slate-100 px-5 py-4">
          <button v-if="step === 'dw'" type="button" class="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100" :aria-label="t('upload.back')" data-testid="upload-source-back" @click="step = 'choose'"><ArrowLeft :size="18" /></button>
          <div class="min-w-0 flex-1">
            <h3 class="truncate text-base font-semibold text-slate-900">{{ step === 'dw' ? t('upload.pickerTitle') : title || t('upload.sourceMenu') }}</h3>
            <p v-if="step === 'choose'" class="text-xs text-slate-500">{{ t('upload.allowed', { exts: extLabel(exts), mb: maxMb ?? '—' }) }}</p>
          </div>
          <button type="button" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
        </div>

        <div v-if="step === 'choose'" class="grid gap-3 p-5 sm:grid-cols-2">
          <button
            type="button"
            class="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed p-6 text-center transition hover:border-brand-400 hover:bg-brand-50/40"
            :class="dragging ? 'border-brand-500 bg-brand-50' : 'border-slate-300'"
            data-testid="upload-source-local"
            @click="emit('local')"
            @dragover.prevent="dragging = true"
            @dragenter.prevent="dragging = true"
            @dragleave.prevent="dragging = false"
            @drop.prevent="onDrop"
          >
            <span class="flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 text-slate-700"><HardDrive :size="24" /></span>
            <span class="text-sm font-semibold text-slate-900">{{ t('upload.sourceLocal') }}</span>
            <span class="text-xs text-slate-500">{{ t('upload.localHint') }}</span>
            <span class="inline-flex items-center gap-1 text-[11px] text-slate-400"><UploadCloud :size="12" /> {{ t('upload.dropHint') }}</span>
          </button>
          <button
            type="button"
            class="flex flex-col items-center gap-2 rounded-2xl border-2 p-6 text-center border-slate-200 transition enabled:hover:border-brand-400 enabled:hover:bg-brand-50/40 disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="!canDw"
            :title="canDw ? undefined : t('upload.dwNoAccess')"
            data-testid="upload-source-dw"
            @click="step = 'dw'"
          >
            <span class="flex h-12 w-12 items-center justify-center rounded-xl bg-brand-50 text-brand-700"><Database :size="24" /></span>
            <span class="text-sm font-semibold text-slate-900">{{ t('upload.sourceDw') }}</span>
            <span class="text-xs text-slate-500">{{ canDw ? t('upload.dwHint') : t('upload.dwNoAccess') }}</span>
          </button>
        </div>

        <div v-else class="min-h-0 flex-1 overflow-y-auto p-5">
          <DataWarriorPicker :exts="exts" :max-mb="maxMb" allow-local @select="(f) => emit('dw', f)" @local="emit('local')" @cancel="emit('close')" />
        </div>
      </div>
    </div>
  </Teleport>
</template>
