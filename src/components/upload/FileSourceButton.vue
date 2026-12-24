<script setup lang="ts">
/**
 * Upload button: clicking it opens the upload modal (UploadSourceDialog) —
 * "Komputer Lokal" (the browser file dialog / drop, the module's formats) or
 * "Data Warrior" (the picker in the same modal). Emits `pick` with a
 * PickedFile; a local file with another format or over the limit emits
 * `problem` instead. The hidden <input type="file"> keeps the module's
 * data-testid (inputTestid), so flows / tests that set its files directly keep
 * working. Expose: open(), openLocal(), openDataWarrior().
 */
import { computed, ref } from 'vue'
import LoadingButton from '../LoadingButton.vue'
import UploadSourceDialog from './UploadSourceDialog.vue'
import { t } from '../../i18n'
import { extLabel, extsOf, localProblem, pickedDw, pickedLocal, type DwFile, type PickedFile } from '../../lib/dataWarriorSource'

const props = withDefaults(
  defineProps<{
    accept: string
    maxMb?: number | null
    loading?: boolean
    loadingText?: string
    disabled?: boolean
    buttonClass?: string
    inputTestid?: string
    testid?: string
    /** Modal title (default: "Pilih sumber file"). */
    title?: string
    /** A plain <button> (custom field-like content) instead of LoadingButton. */
    plain?: boolean
  }>(),
  { maxMb: null, loading: false, loadingText: undefined, disabled: false, buttonClass: 'btn btn-secondary', inputTestid: undefined, testid: undefined, title: '', plain: false }
)
const emit = defineEmits<{ (e: 'pick', file: PickedFile): void; (e: 'problem', message: string): void }>()

const exts = computed(() => extsOf(props.accept))
const input = ref<HTMLInputElement | null>(null)
const dialog = ref<'closed' | 'choose' | 'dw'>('closed')

function open(): void {
  if (props.disabled || props.loading) return
  dialog.value = 'choose'
}
/** Straight to the browser file dialog (must run inside a user click). */
function openLocal(): void {
  dialog.value = 'closed'
  input.value?.click()
}
function openDataWarrior(): void {
  if (props.disabled || props.loading) return
  dialog.value = 'dw'
}
function take(file: File | undefined | null): void {
  if (!file) return
  dialog.value = 'closed'
  const problem = localProblem(file, exts.value, props.maxMb ? props.maxMb * 1024 * 1024 : null)
  if (problem === 'type') return void emit('problem', t('upload.fileType', { exts: extLabel(exts.value) }))
  if (problem === 'size') return void emit('problem', t('upload.fileTooLarge', { mb: props.maxMb ?? '' }))
  emit('pick', pickedLocal(file))
}
function onChange(e: Event): void {
  const el = e.target as HTMLInputElement
  const file = el.files?.[0]
  el.value = ''
  take(file)
}
function onDw(f: DwFile): void {
  dialog.value = 'closed'
  emit('pick', pickedDw(f))
}

defineExpose({ open, openLocal, openDataWarrior })
</script>

<template>
  <div class="relative inline-flex">
    <button v-if="plain" type="button" :class="buttonClass" :disabled="disabled || loading" aria-haspopup="dialog" :data-testid="testid" @click="open">
      <slot />
    </button>
    <LoadingButton v-else :class="buttonClass" :loading="loading" :loading-text="loadingText" :disabled="disabled" aria-haspopup="dialog" :data-testid="testid" @click="open">
      <slot />
    </LoadingButton>
    <input ref="input" type="file" :accept="accept" class="hidden" :data-testid="inputTestid" @change="onChange" />

    <UploadSourceDialog
      v-if="dialog !== 'closed'"
      :exts="exts"
      :max-mb="maxMb"
      :title="title"
      :start-dw="dialog === 'dw'"
      @local="openLocal"
      @file="take"
      @dw="onDw"
      @close="dialog = 'closed'"
    />
  </div>
</template>
