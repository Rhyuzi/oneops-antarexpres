<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import LoadingButton from '../LoadingButton.vue'
import { FILE_NAME_MAX, FOLDER_NAME_MAX, extensionOf, finalName, renameError, stemLength } from '../../lib/rename'
import { t, type MessageKey } from '../../i18n'

/** Rename a folder or file (F2 or the ⋮ menu): Enter saves, Esc cancels. */
const props = defineProps<{
  kind: 'folder' | 'file'
  name: string
  /** Other names in the same folder (name clash shown before saving). */
  siblings: string[]
  busy: boolean
}>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'save', name: string): void }>()

const value = ref(props.name)
const input = ref<HTMLInputElement | null>(null)

const ERROR_KEYS: Record<string, MessageKey> = {
  empty: 'storage.renameErrEmpty',
  invalidChars: 'storage.renameErrChars',
  tooLong: 'storage.renameErrLong',
  conflict: 'storage.renameErrConflict',
}
const result = computed(() => finalName(props.kind, value.value, props.name))
const unchanged = computed(() => result.value === props.name || value.value === props.name)
const error = computed(() => (unchanged.value ? null : renameError(props.kind, value.value, props.name, props.siblings)))
const max = computed(() => (props.kind === 'folder' ? FOLDER_NAME_MAX : FILE_NAME_MAX))
const keptExtension = computed(() =>
  props.kind === 'file' && !error.value && !unchanged.value && !extensionOf(value.value.trim()) ? extensionOf(props.name) : ''
)

function submit(): void {
  if (props.busy || error.value) return
  if (unchanged.value) emit('close')
  else emit('save', result.value)
}
function onEnter(e: KeyboardEvent): void {
  if (!e.isComposing) submit()
}
function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing || props.busy) return
  e.preventDefault()
  emit('close')
}

onMounted(() => {
  window.addEventListener('keydown', onKey)
  input.value?.focus()
  input.value?.setSelectionRange(0, stemLength(props.kind, props.name))
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="!busy && emit('close')">
      <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="rename-title" data-testid="rename-dialog">
        <h3 id="rename-title" class="section-title mb-4">{{ kind === 'folder' ? t('storage.renameFolder') : t('storage.renameFile') }}</h3>
        <input
          ref="input"
          v-model="value"
          class="input"
          type="text"
          aria-labelledby="rename-title"
          data-testid="rename-input"
          :aria-invalid="Boolean(error)"
          @keydown.enter.prevent="onEnter"
        />
        <p v-if="error" class="mt-2 text-xs text-rose-600" role="alert" data-testid="rename-error">{{ t(ERROR_KEYS[error], { max }) }}</p>
        <p v-else-if="keptExtension" class="mt-2 text-xs text-slate-500">{{ t('storage.renameKeepExt', { ext: keptExtension }) }}</p>
        <p v-else class="mt-2 text-xs text-slate-400">{{ t('storage.renameHint') }}</p>
        <div class="mt-4 flex justify-end gap-3">
          <button type="button" class="btn btn-secondary" :disabled="busy" @click="emit('close')">{{ t('common.cancel') }}</button>
          <LoadingButton
            class="btn btn-primary"
            data-testid="rename-save"
            :loading-text="t('common.renaming')"
            :loading="busy"
            :disabled="Boolean(error)"
            @click="submit"
          >
            {{ t('common.rename') }}
          </LoadingButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>
