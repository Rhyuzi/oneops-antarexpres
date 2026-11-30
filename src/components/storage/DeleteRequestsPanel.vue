<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Loader2, Trash2, X } from 'lucide-vue-next'
import NotificationFeed from './NotificationFeed.vue'
import DeleteRequestCard from './DeleteRequestCard.vue'
import {
  approveDeleteRequest,
  listDeleteRequests,
  listNotifications,
  markNotificationsRead,
  rejectDeleteRequest,
  type DeleteRequest,
  type DeleteRequestStatus,
  type StorageNotification,
} from '../../lib/storageApi'
import LoadingButton from '../LoadingButton.vue'
import { useKeyedActions } from '../../composables/useAsyncAction'
import { formatNumber, t, type MessageKey } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/**
 * Data Warrior delete-approval queue: filter by status (Pending / Approved /
 * Rejected / All) with counts, ACC / Reject for Super Admin (the API refuses
 * everyone else with 403), and the viewer's notifications as a social-feed
 * list (NotificationFeed: unread highlighted, click = read, mark all as read).
 */
const emit = defineEmits<{
  (e: 'close'): void
  /** Something was deleted / decided: the parent refreshes folders, files and the badge. */
  (e: 'changed'): void
  (e: 'toast', kind: 'success' | 'error' | 'info', message: string): void
}>()

type Filter = DeleteRequestStatus | 'all'
const FILTERS: Array<{ value: Filter; label: MessageKey }> = [
  { value: 'pending', label: 'storage.drStatusPending' },
  { value: 'approved', label: 'storage.drStatusApproved' },
  { value: 'rejected', label: 'storage.drStatusRejected' },
  { value: 'all', label: 'storage.drStatusAll' },
]

const filter = ref<Filter>('pending')
const requests = ref<DeleteRequest[]>([])
const counts = ref<Record<DeleteRequestStatus, number>>({ pending: 0, approved: 0, rejected: 0 })
const canDecide = ref(false)
const loading = ref(true)
const error = ref('')
const notifications = ref<StorageNotification[]>([])
const approveTarget = ref<DeleteRequest | null>(null)
const rejectTarget = ref<DeleteRequest | null>(null)
const rejectNote = ref('')
const ops = useKeyedActions()

const allCount = computed(() => counts.value.pending + counts.value.approved + counts.value.rejected)

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const out = await listDeleteRequests(filter.value)
    requests.value = out.requests
    counts.value = out.counts
    canDecide.value = out.canDecide
  } catch (err) {
    error.value = apiErrorMessage(err, 'storage.drLoadFailed')
  } finally {
    loading.value = false
  }
}

async function loadNotifications(): Promise<void> {
  try {
    const out = await listNotifications()
    notifications.value = out.notifications.slice(0, 30)
  } catch {
    /* notifications are optional */
  }
}

/** Optimistic: the item turns "read" at once; the badge refreshes via 'changed'. */
async function markRead(id: number): Promise<void> {
  const n = notifications.value.find((x) => x.id === id)
  if (!n || n.read_at) return
  n.read_at = new Date().toISOString()
  try {
    await markNotificationsRead([id])
  } finally {
    emit('changed')
  }
}
async function markAllRead(): Promise<void> {
  const now = new Date().toISOString()
  notifications.value.forEach((n) => { if (!n.read_at) n.read_at = now })
  try {
    await markNotificationsRead()
  } finally {
    emit('changed')
  }
}

onMounted(() => {
  void load()
  void loadNotifications()
})

function setFilter(f: Filter): void {
  filter.value = f
  void load()
}

async function doApprove(r: DeleteRequest): Promise<void> {
  try {
    const out = await approveDeleteRequest(r.id)
    approveTarget.value = null
    emit('toast', 'success', out.result.already_deleted
      ? t('storage.drAlreadyDeleted', { name: r.target_name })
      : t('storage.drApprovedDone', { name: r.target_name }))
    if (out.result.r2 && out.result.r2.failed) emit('toast', 'info', t('storage.r2Queued', { count: formatNumber(out.result.r2.failed) }))
    emit('changed')
    await load()
  } catch (err) {
    emit('toast', 'error', apiErrorMessage(err, 'storage.drDecideFailed'))
    await load()
  }
}

async function doReject(r: DeleteRequest): Promise<void> {
  try {
    await rejectDeleteRequest(r.id, rejectNote.value)
    rejectTarget.value = null
    rejectNote.value = ''
    emit('toast', 'success', t('storage.drRejectedDone', { name: r.target_name }))
    emit('changed')
    await load()
  } catch (err) {
    emit('toast', 'error', apiErrorMessage(err, 'storage.drDecideFailed'))
    await load()
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
      <div class="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" role="dialog" data-testid="delete-requests-panel">
        <div class="flex items-center gap-3 border-b border-slate-200 px-5 py-3.5">
          <Trash2 :size="20" class="text-rose-600" />
          <p class="flex-1 font-semibold text-slate-900">{{ t('storage.deleteRequests') }}</p>
          <button class="rounded-lg p-2 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')">
            <X :size="18" />
          </button>
        </div>

        <div class="overflow-auto p-5">
          <!-- Notifications (social feed) -->
          <NotificationFeed v-if="notifications.length" :notifications="notifications" @read="markRead" @read-all="markAllRead" />

          <!-- Status filter -->
          <div class="mb-4 flex flex-wrap gap-2" role="tablist">
            <button
              v-for="f in FILTERS"
              :key="f.value"
              type="button"
              role="tab"
              class="rounded-full border px-3 py-1 text-sm"
              :class="filter === f.value ? 'border-indigo-400 bg-indigo-50 font-semibold text-indigo-800' : 'border-slate-200 text-slate-600 hover:bg-slate-50'"
              :aria-selected="filter === f.value"
              :data-testid="`dr-filter-${f.value}`"
              @click="setFilter(f.value)"
            >
              {{ t(f.label) }}
              <span class="ml-1 text-xs text-slate-400" :data-testid="`dr-count-${f.value}`">{{ formatNumber(f.value === 'all' ? allCount : counts[f.value]) }}</span>
            </button>
          </div>

          <p v-if="!canDecide" class="mb-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">{{ t('storage.drOnlySuper') }}</p>

          <div v-if="loading" class="flex justify-center py-10 text-slate-400"><Loader2 :size="26" class="animate-spin" /></div>
          <p v-else-if="error" class="rounded-xl bg-rose-50 p-4 text-sm text-rose-700">{{ error }}</p>
          <p v-else-if="!requests.length" class="py-10 text-center text-sm text-slate-500" data-testid="dr-empty">{{ t('storage.drEmpty') }}</p>

          <ul v-else class="space-y-3">
            <DeleteRequestCard
              v-for="r in requests"
              :key="r.id"
              :request="r"
              :can-decide="canDecide"
              :busy="ops.isBusy(r.id)"
              @approve="approveTarget = r"
              @reject="rejectTarget = r; rejectNote = ''"
            />
          </ul>
        </div>
      </div>

      <!-- ACC confirm -->
      <div v-if="approveTarget" class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4" @click.self="approveTarget = null">
        <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" data-testid="dr-approve-dialog">
          <h3 class="mb-2 text-base font-semibold text-rose-700">{{ t('storage.drApproveTitle') }}</h3>
          <p class="text-sm text-slate-600">{{ t('storage.drApproveBody', { name: approveTarget.target_name }) }}</p>
          <div class="mt-5 flex justify-end gap-3">
            <button class="btn btn-secondary" @click="approveTarget = null">{{ t('common.cancel') }}</button>
            <LoadingButton
              class="btn btn-danger"
              :loading-text="t('common.deleting')"
              :loading="ops.isPending(approveTarget.id, 'approve')"
              :disabled="ops.isBusy(approveTarget.id)"
              data-testid="dr-approve-confirm"
              @click="ops.run(approveTarget.id, 'approve', () => doApprove(approveTarget!))"
            >
              {{ t('storage.drApprove') }}
            </LoadingButton>
          </div>
        </div>
      </div>

      <!-- Reject with optional note -->
      <div v-if="rejectTarget" class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4" @click.self="rejectTarget = null">
        <div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl" role="dialog" data-testid="dr-reject-dialog">
          <h3 class="mb-2 text-base font-semibold text-slate-900">{{ t('storage.drRejectTitle') }}</h3>
          <p class="mb-3 text-sm text-slate-600">{{ t('storage.drRejectBody', { name: rejectTarget.target_name }) }}</p>
          <label class="label" for="dr-reject-note">{{ t('storage.drRejectNote') }}</label>
          <textarea id="dr-reject-note" v-model="rejectNote" class="input min-h-[72px]" maxlength="500" data-testid="dr-reject-note" />
          <div class="mt-5 flex justify-end gap-3">
            <button class="btn btn-secondary" @click="rejectTarget = null">{{ t('common.cancel') }}</button>
            <LoadingButton
              class="btn btn-primary"
              :loading="ops.isPending(rejectTarget.id, 'reject')"
              :disabled="ops.isBusy(rejectTarget.id)"
              data-testid="dr-reject-confirm"
              @click="ops.run(rejectTarget.id, 'reject', () => doReject(rejectTarget!))"
            >
              {{ t('storage.drReject') }}
            </LoadingButton>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
