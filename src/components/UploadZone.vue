<script setup lang="ts">
/**
 * Number Rechecking upload: the shared source-aware zone (Komputer Lokal /
 * Data Warrior). The rechecker reads the spreadsheet in the browser, so a
 * Data Warrior pick is fetched through the server (access, format and size
 * checked there) and handed over as a File — `select` keeps its signature.
 */
import { ref } from 'vue'
import { Loader2 } from 'lucide-vue-next'
import FileSourceZone from './upload/FileSourceZone.vue'
import { t } from '../i18n'
import { apiErrorMessage } from '../i18n/systemMessages'
import { blobErrorToJson, dwFileAsFile, extsOf, type PickedFile } from '../lib/dataWarriorSource'

const ACCEPT = '.xlsx,.xls'
const MAX_MB = 30

// busy: the parent is still reading the previous file — picks/drops are ignored.
const props = withDefaults(defineProps<{ busy?: boolean }>(), { busy: false })
const emit = defineEmits<{ (e: 'select', file: File): void }>()

const picked = ref<PickedFile | null>(null)
const fetching = ref(false)
const problem = ref('')

async function onPick(p: PickedFile): Promise<void> {
  problem.value = ''
  if (p.source === 'local' && p.file) {
    picked.value = p
    emit('select', p.file)
    return
  }
  if (!p.dw) return
  fetching.value = true
  try {
    const file = await dwFileAsFile(p.dw, 'number_rechecking', extsOf(ACCEPT), MAX_MB)
    picked.value = p
    emit('select', file)
  } catch (err) {
    problem.value = apiErrorMessage(await blobErrorToJson(err), 'upload.error')
  } finally {
    fetching.value = false
  }
}
</script>

<template>
  <div class="mt-3 space-y-2">
    <FileSourceZone :accept="ACCEPT" :max-mb="MAX_MB" :busy="props.busy || fetching" :picked="picked" :hint="t('rechecker.dropHint')" @pick="onPick" @problem="(m) => (problem = m)" />
    <p v-if="fetching || props.busy" class="inline-flex items-center gap-2 text-sm text-brand-700" role="status" data-testid="upload-fetching">
      <Loader2 :size="16" class="animate-spin" /> {{ fetching ? t('upload.fetching') : t('rechecker.readingFile') }}
    </p>
    <p v-if="problem" class="text-sm text-rose-600" data-testid="upload-problem">{{ problem }}</p>
  </div>
</template>
