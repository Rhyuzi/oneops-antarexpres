<script setup lang="ts">
/**
 * Upload area: a drop box with one button. The button opens the upload modal
 * (Komputer Lokal / Data Warrior — UploadSourceDialog via FileSourceButton);
 * a file dropped on the box is a local pick. The chosen file shows as a
 * summary with its source badge and the quick "switch to local / Data
 * Warrior". Emits `pick` (PickedFile) or `problem`.
 * The local <input type="file"> keeps the module's data-testid (inputTestid).
 */
import { computed, ref } from 'vue'
import { UploadCloud } from 'lucide-vue-next'
import FileSourceButton from './FileSourceButton.vue'
import FileSourceSummary from './FileSourceSummary.vue'
import { t } from '../../i18n'
import { extLabel, extsOf, localProblem, pickedLocal, type PickedFile } from '../../lib/dataWarriorSource'

const props = withDefaults(
  defineProps<{
    accept: string
    maxMb?: number | null
    busy?: boolean
    /** The current choice (summary shown in the box). */
    picked?: PickedFile | null
    inputTestid?: string
    /** Extra line under the title (module hint). */
    hint?: string
  }>(),
  { maxMb: null, busy: false, picked: null, inputTestid: undefined, hint: '' }
)
const emit = defineEmits<{ (e: 'pick', file: PickedFile): void; (e: 'problem', message: string): void }>()

const exts = computed(() => extsOf(props.accept))
const button = ref<InstanceType<typeof FileSourceButton> | null>(null)
const dragging = ref(false)

function onDrop(e: DragEvent): void {
  dragging.value = false
  const file = e.dataTransfer?.files?.[0]
  if (!file || props.busy) return
  const problem = localProblem(file, exts.value, props.maxMb ? props.maxMb * 1024 * 1024 : null)
  if (problem === 'type') return void emit('problem', t('upload.fileType', { exts: extLabel(exts.value) }))
  if (problem === 'size') return void emit('problem', t('upload.fileTooLarge', { mb: props.maxMb ?? '' }))
  emit('pick', pickedLocal(file))
}
</script>

<template>
  <div
    class="rounded-2xl border-2 border-dashed p-4 transition"
    :class="[dragging ? 'border-brand-500 bg-brand-50' : 'border-slate-300 bg-slate-50', busy ? 'opacity-70' : '']"
    data-testid="upload-zone"
    @dragover.prevent="dragging = true"
    @dragenter.prevent="dragging = true"
    @dragleave.prevent="dragging = false"
    @drop.prevent="onDrop"
  >
    <div class="flex flex-wrap items-center gap-3">
      <div v-if="!picked" class="flex min-w-0 flex-1 items-center gap-3">
        <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-100 text-brand-600"><UploadCloud :size="20" /></span>
        <span class="min-w-0">
          <span class="block text-sm font-medium text-slate-700">{{ t('upload.zoneTitle') }}</span>
          <span class="block text-xs text-slate-500">{{ t('upload.allowed', { exts: extLabel(exts), mb: maxMb ?? '—' }) }}</span>
          <span v-if="hint" class="block text-xs text-slate-500">{{ hint }}</span>
        </span>
      </div>
      <div v-else class="min-w-0 flex-1">
        <FileSourceSummary :picked="picked" :busy="busy" @switch-local="button?.openLocal()" @switch-dw="button?.openDataWarrior()" />
      </div>
      <FileSourceButton
        ref="button"
        :accept="accept"
        :max-mb="maxMb"
        :disabled="busy"
        button-class="btn btn-secondary shrink-0 px-3 py-1.5 text-sm"
        :input-testid="inputTestid"
        testid="upload-choose"
        @pick="(f) => emit('pick', f)"
        @problem="(m) => emit('problem', m)"
      >
        {{ picked ? t('upload.change') : t('upload.choose') }}
      </FileSourceButton>
    </div>
  </div>
</template>
