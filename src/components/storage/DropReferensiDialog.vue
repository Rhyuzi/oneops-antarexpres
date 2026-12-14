<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { Folder } from 'lucide-vue-next'
import { MAX_REFERENSI, cleanReferensi, referensiError, withReferensi, type DropFolder } from '../../lib/dropReferensi'
import { formatNumber, t, tn, type MessageKey } from '../../i18n'

/** Reference number mode: one referensi per dropped folder, asked before anything is uploaded. */
const props = defineProps<{ folders: DropFolder[]; looseFiles: number }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'confirm', refs: Map<string, string>): void }>()

const values = reactive<Record<string, string>>(Object.fromEntries(props.folders.map((f) => [f.key, ''])))
const showErrors = ref(false)
const list = ref<HTMLElement | null>(null)

const ERROR_KEYS: Record<string, MessageKey> = {
  required: 'storage.referensiErrRequired',
  tooLong: 'storage.referensiErrLong',
  noAlnum: 'storage.referensiErrAlnum',
}
/** An empty field is only an error once the user tries to upload. */
const errorOf = (f: DropFolder) => {
  const err = referensiError(values[f.key])
  return err === 'required' && !showErrors.value ? null : err
}
const previewOf = (f: DropFolder) => withReferensi(cleanReferensi(values[f.key]) || t('storage.referensiPlaceholder'), f.sample)
const firstValue = computed(() => (props.folders.length > 1 ? values[props.folders[0].key] : ''))

const inputs = () => Array.from(list.value?.querySelectorAll<HTMLInputElement>('input') ?? [])
function focusProblem(): void {
  const i = props.folders.findIndex((f) => referensiError(values[f.key]))
  void nextTick(() => inputs()[i]?.focus())
}
function submit(): void {
  showErrors.value = true
  if (props.folders.some((f) => referensiError(values[f.key]))) return focusProblem()
  emit('confirm', new Map(props.folders.map((f) => [f.key, cleanReferensi(values[f.key])])))
}
function copyFirst(): void {
  for (const f of props.folders) values[f.key] = firstValue.value
}
/** Enter: next empty field, or upload when all are filled. */
function onEnter(e: KeyboardEvent, index: number): void {
  if (e.isComposing) return
  const next = props.folders.findIndex((f, i) => i > index && !cleanReferensi(values[f.key]))
  if (next >= 0 && !referensiError(values[props.folders[index].key])) inputs()[next]?.focus()
  else submit()
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && !e.isComposing) emit('close')
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  inputs()[0]?.focus()
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
      <div class="flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl bg-white p-6 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="referensi-title" data-testid="referensi-dialog">
        <h3 id="referensi-title" class="section-title mb-1">{{ t('storage.referensiTitle') }}</h3>
        <p class="mb-4 text-sm text-slate-500">{{ t('storage.referensiBody') }}</p>

        <div ref="list" class="-mx-1 flex-1 space-y-4 overflow-y-auto px-1">
          <div v-for="(f, i) in folders" :key="f.key">
            <label :for="`referensi-${i}`" class="mb-1.5 flex min-w-0 items-center gap-2 text-sm font-medium text-slate-700">
              <Folder :size="15" class="shrink-0 text-indigo-500" />
              <span class="truncate" :title="f.name">{{ f.name }}</span>
              <span class="shrink-0 text-xs font-normal text-slate-400">{{ tn(f.fileCount, 'storage.fileCountOne', 'storage.fileCountOther') }}</span>
            </label>
            <input
              :id="`referensi-${i}`"
              v-model="values[f.key]"
              class="input"
              type="text"
              autocomplete="off"
              :placeholder="t('storage.referensiPlaceholder')"
              :aria-invalid="Boolean(errorOf(f))"
              data-testid="referensi-input"
              @keydown.enter.prevent="onEnter($event, i)"
            />
            <p v-if="errorOf(f)" class="mt-1 text-xs text-rose-600" role="alert" data-testid="referensi-error">{{ t(ERROR_KEYS[errorOf(f) as string], { max: MAX_REFERENSI }) }}</p>
            <p v-else class="mt-1 break-all text-xs text-slate-500" data-testid="referensi-preview">{{ t('storage.referensiPreview', { name: previewOf(f) }) }}</p>
          </div>
        </div>

        <button
          v-if="folders.length > 1"
          type="button"
          class="mt-3 self-start text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:text-slate-300"
          :disabled="Boolean(referensiError(firstValue))"
          data-testid="referensi-copy"
          @click="copyFirst"
        >
          {{ t('storage.referensiCopyFirst') }}
        </button>
        <p v-if="looseFiles" class="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
          {{ t('storage.referensiLoose', { count: formatNumber(looseFiles) }) }}
        </p>

        <div class="mt-5 flex justify-end gap-3">
          <button type="button" class="btn btn-secondary" @click="emit('close')">{{ t('common.cancel') }}</button>
          <button type="button" class="btn btn-primary" data-testid="referensi-confirm" @click="submit">{{ t('storage.upload') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
