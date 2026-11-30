<script setup lang="ts">
import { Check, File as FileIcon, Folder, X } from 'lucide-vue-next'
import { formatBytes, formatDate, type DeleteRequest, type DeleteRequestStatus } from '../../lib/storageApi'
import { formatNumber, t, type MessageKey } from '../../i18n'

/**
 * One delete request: name + path on the left, status badge on the RIGHT of
 * the title row (justify-between), details below, ACC / Reject (Super Admin,
 * pending only) right-aligned at the bottom.
 */
defineProps<{ request: DeleteRequest; canDecide: boolean; busy?: boolean }>()
const emit = defineEmits<{ (e: 'approve'): void; (e: 'reject'): void }>()

const STATUS_CLS: Record<DeleteRequestStatus, string> = {
  pending: 'bg-amber-100 text-amber-800 ring-amber-200',
  approved: 'bg-emerald-100 text-emerald-700 ring-emerald-200',
  rejected: 'bg-slate-100 text-slate-600 ring-slate-200',
}
const STATUS_LABEL: Record<DeleteRequestStatus, MessageKey> = {
  pending: 'storage.drStatusPending',
  approved: 'storage.drStatusApproved',
  rejected: 'storage.drStatusRejected',
}
</script>

<template>
  <li class="rounded-xl border border-slate-200 bg-white p-4" data-testid="dr-item" :data-request-id="request.id" :data-status="request.status">
    <!-- Title row: name / path left, status badge right -->
    <div class="flex items-start justify-between gap-3" data-testid="dr-header">
      <div class="flex min-w-0 items-start gap-3">
        <Folder v-if="request.target_type === 'folder'" :size="20" class="mt-0.5 shrink-0 text-amber-500" />
        <FileIcon v-else :size="20" class="mt-0.5 shrink-0 text-slate-500" />
        <div class="min-w-0">
          <p class="truncate font-semibold text-slate-800" :title="request.target_name" data-testid="dr-name">{{ request.target_name }}</p>
          <p class="truncate text-xs text-slate-400" :title="request.target_path || ''">{{ request.target_path }}</p>
        </div>
      </div>
      <span
        class="shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1"
        :class="STATUS_CLS[request.status]"
        data-testid="dr-status"
      >{{ t(STATUS_LABEL[request.status]) }}</span>
    </div>

    <!-- Details -->
    <div class="mt-2 space-y-0.5 pl-8 text-xs text-slate-500">
      <p>
        <template v-if="request.target_type === 'folder'">{{ t('storage.drAffected', { folders: formatNumber(request.folder_count), files: formatNumber(request.file_count) }) }} · </template>
        {{ formatBytes(request.total_bytes) }}
      </p>
      <p>{{ t('storage.drRequestedBy', { name: request.requested_by_name || '—', date: formatDate(request.requested_at) }) }}</p>
      <p v-if="request.status !== 'pending'">{{ t('storage.drDecidedBy', { name: request.decided_by_name || '—', date: formatDate(request.decided_at) }) }}</p>
      <p v-if="request.decision_note" class="mt-1 rounded-lg bg-slate-50 px-2 py-1 text-slate-600">{{ t('storage.drNote', { note: request.decision_note }) }}</p>
      <p v-if="request.result && request.result.already_deleted">{{ t('storage.drAlreadyDeletedShort') }}</p>
    </div>

    <!-- Actions (Super Admin, pending) -->
    <div v-if="canDecide && request.status === 'pending'" class="mt-3 flex flex-wrap justify-end gap-2" data-testid="dr-actions">
      <button type="button" class="btn btn-secondary px-3 py-1.5 text-sm" :disabled="busy" data-testid="dr-reject" @click="emit('reject')">
        <X :size="14" /> {{ t('storage.drReject') }}
      </button>
      <button type="button" class="btn btn-danger px-3 py-1.5 text-sm" :disabled="busy" data-testid="dr-approve" @click="emit('approve')">
        <Check :size="14" /> {{ t('storage.drApprove') }}
      </button>
    </div>
  </li>
</template>
