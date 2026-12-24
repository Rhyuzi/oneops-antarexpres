<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { FileUp, Plus, RotateCcw, Trash2, X } from 'lucide-vue-next'
import LoadingButton from '../LoadingButton.vue'
import { toUploadPayload, type PickedFile } from '../../lib/dataWarriorSource'
import FileSourceButton from '../../components/upload/FileSourceButton.vue'
import FileSourceSummary from '../../components/upload/FileSourceSummary.vue'
import {
  importIncentiveSettings,
  saveIncentiveSettings,
  type ComponentKey,
  type IncentiveSettings,
  type Matrix,
  type Scheme,
} from '../../lib/incentiveApi'
import { COMPONENTS, COMPONENT_LABEL as LABEL, conditionTexts } from '../../lib/incentiveMatrix'
import { useAsyncAction } from '../../composables/useAsyncAction'
import { formatNumber, t } from '../../i18n'
import { apiErrorMessage } from '../../i18n/systemMessages'

/**
 * Incentive settings: KPI matrix laid out like the MATRICS sheet (TIER 1 … 3:
 * condition + FEE; no bobot — BREAKDOWN derives it), SLA gate, SLA-tier
 * amounts, INSENTIF COD, scheme per wilayah, DISTRIC COORD (name, own tier
 * amounts, gerai) and gerai with an assistant coordinator. Percentages are
 * edited as % and stored as fractions. "Import" fills the form from a
 * previous INSENTIF workbook; nothing is saved until Save.
 */
const props = defineProps<{ settings: IncentiveSettings }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', s: IncentiveSettings): void }>()

const toPct = (v: number): number => Math.round(v * 1e6) / 1e4
const fromPct = (v: number | string): number => Math.round(Number(v) * 100) / 1e4

interface CoordForm { name: string; t1: number; a1: number; t2: number; a2: number; hub_ids: number[] }

function matrixForm(m: Matrix) {
  return {
    components: Object.fromEntries(
      COMPONENTS.map((k) => [k, { direction: m.components[k].direction, tiers: m.components[k].tiers.map((x) => ({ limit: x.limit === null ? null : toPct(x.limit), fee: x.fee })) }])
    ) as Record<ComponentKey, { direction: 'higher' | 'lower'; tiers: Array<{ limit: number | null; fee: number }> }>,
    gate: toPct(m.gateMinSla),
    slaScheme: m.slaScheme.map((x) => ({ min: toPct(x.min), amount: x.amount })),
    codMin: toPct(m.cod.minRate),
    codAmount: m.cod.amount,
    district: m.district.map((x) => ({ min: toPct(x.min), amount: x.amount })),
    notes: m.notes.join('\n'),
  }
}

const form = reactive({
  matrix: matrixForm(props.settings.matrix),
  schemes: Object.fromEntries(props.settings.areas.map((a) => [a.wilayah_id, a.scheme])) as Record<number, Scheme>,
  coordinators: props.settings.coordinators.map((c) => ({ name: c.name, t1: toPct(c.tier1_min), a1: c.tier1_amount, t2: toPct(c.tier2_min), a2: c.tier2_amount, hub_ids: [...c.hub_ids] })) as CoordForm[],
  asscord: new Set(props.settings.asscordHubIds),
})
const error = ref('')
const notice = ref('')
const readOnly = computed(() => !props.settings.canManage)
/** Condition texts exactly as the MATRICS sheet will show them (live while editing). */
const conditions = computed(() =>
  Object.fromEntries(
    COMPONENTS.map((k) => {
      const c = form.matrix.components[k]
      return [k, conditionTexts({ direction: c.direction, tiers: c.tiers.map((x) => ({ limit: x.limit === null ? null : fromPct(x.limit), fee: x.fee })) })]
    })
  ) as Record<ComponentKey, string[]>
)

/** LAST MILE gerai grouped by wilayah (gerai without a wilayah last). */
const hubGroups = computed(() => {
  const groups = new Map<string, { name: string; linked: boolean; hubs: IncentiveSettings['hubs'] }>()
  for (const h of props.settings.hubs) {
    const name = h.wilayah || h.dest_code || '—'
    if (!groups.has(name)) groups.set(name, { name, linked: Boolean(h.wilayah), hubs: [] })
    groups.get(name)!.hubs.push(h)
  }
  return [...groups.values()].sort((a, b) => Number(b.linked) - Number(a.linked) || a.name.localeCompare(b.name))
})
const owner = computed(() => {
  const m = new Map<number, number>()
  form.coordinators.forEach((c, i) => c.hub_ids.forEach((id) => m.set(id, i)))
  return m
})

function toggleHub(ci: number, id: number): void {
  const c = form.coordinators[ci]
  c.hub_ids = c.hub_ids.includes(id) ? c.hub_ids.filter((x) => x !== id) : [...c.hub_ids, id]
}
function toggleAsscord(id: number): void {
  if (form.asscord.has(id)) form.asscord.delete(id)
  else form.asscord.add(id)
}
function addCoordinator(): void {
  form.coordinators.push({ name: '', t1: 96, a1: 150000, t2: 95, a2: 100000, hub_ids: [] })
}
function resetMatrix(): void {
  form.matrix = matrixForm(props.settings.defaults)
}

/** Last imported file (source badge next to the notice). */
const lastImport = ref<PickedFile | null>(null)
const importAction = useAsyncAction(async (file: PickedFile) => {
  error.value = ''
  notice.value = ''
  lastImport.value = file
  try {
    const p = await importIncentiveSettings(await toUploadPayload(file))
    form.coordinators = p.coordinators.map((c) => ({ name: c.name, t1: toPct(c.tier1_min), a1: c.tier1_amount, t2: toPct(c.tier2_min), a2: c.tier2_amount, hub_ids: c.hub_ids }))
    form.asscord = new Set(p.asscordHubIds)
    for (const a of p.areas) form.schemes[a.wilayah_id] = a.scheme
    notice.value = t('incentive.st.importDone') + (p.unknownGerai.length ? ` ${t('incentive.st.importUnknown', { names: p.unknownGerai.join(', ') })}` : '')
  } catch (err) {
    error.value = apiErrorMessage(err, 'incentive.settingsFailed')
  }
})

const save = useAsyncAction(async () => {
  error.value = ''
  const m = form.matrix
  const matrix: Matrix = {
    components: Object.fromEntries(
      COMPONENTS.map((k) => [k, { direction: m.components[k].direction, tiers: m.components[k].tiers.map((x) => ({ limit: x.limit === null ? null : fromPct(x.limit), fee: Number(x.fee) })) }])
    ) as Matrix['components'],
    gateMinSla: fromPct(m.gate),
    slaScheme: m.slaScheme.map((x) => ({ min: fromPct(x.min), amount: Number(x.amount) })),
    cod: { minRate: fromPct(m.codMin), amount: Number(m.codAmount) },
    district: m.district.map((x) => ({ min: fromPct(x.min), amount: Number(x.amount) })),
    notes: m.notes.split('\n').map((s) => s.trim()).filter(Boolean),
  }
  try {
    const saved = await saveIncentiveSettings({
      matrix,
      areas: Object.entries(form.schemes).map(([id, scheme]) => ({ wilayah_id: Number(id), scheme })),
      coordinators: form.coordinators.map((c) => ({ name: c.name, tier1_min: fromPct(c.t1), tier1_amount: Number(c.a1), tier2_min: fromPct(c.t2), tier2_amount: Number(c.a2), hub_ids: c.hub_ids })),
      asscordHubIds: [...form.asscord],
    })
    emit('saved', saved)
  } catch (err) {
    error.value = apiErrorMessage(err, 'incentive.settingsFailed')
  }
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4" @click.self="emit('close')">
    <div class="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl" role="dialog" :aria-label="t('incentive.st.title')" data-testid="incentive-settings">
      <div class="flex items-center gap-3 border-b border-slate-200 px-5 py-3.5">
        <p class="flex-1 font-semibold text-slate-900">{{ t('incentive.st.title') }}</p>
        <template v-if="!readOnly">
          <FileSourceButton
            accept=".xlsx,.xls"
            :max-mb="10"
            button-class="btn btn-secondary px-3 py-1.5 text-sm"
            :loading="importAction.pending"
            :loading-text="t('incentive.st.importing')"
            testid="incentive-import"
            input-testid="incentive-import-input"
            @pick="(f) => importAction.run(f)"
            @problem="(m) => (error = m)"
          >
            <FileUp :size="15" /> {{ t('incentive.st.import') }}
          </FileSourceButton>
        </template>
        <button type="button" class="rounded-lg p-2 text-slate-400 hover:bg-slate-100" :aria-label="t('common.close')" @click="emit('close')"><X :size="18" /></button>
      </div>

      <!-- Scroll container: a <fieldset> does not shrink inside a flex column
           (its min-height stays at the content height), so it cannot scroll itself. -->
      <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="incentive-settings-body">
      <fieldset class="min-w-0 space-y-6 p-5" :disabled="readOnly">
        <p v-if="readOnly" class="rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-500">{{ t('incentive.st.readOnly') }}</p>
        <FileSourceSummary v-if="notice && lastImport" :picked="lastImport" :switches="false" />
        <p v-if="notice" class="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800" data-testid="incentive-import-notice">{{ notice }}</p>

        <!-- Scheme per wilayah -->
        <section>
          <h4 class="mb-2 text-sm font-semibold text-slate-800">{{ t('incentive.st.areas') }}</h4>
          <div class="grid gap-2 sm:grid-cols-2">
            <div v-for="a in settings.areas" :key="a.wilayah_id" class="flex items-center gap-3 rounded-xl border border-slate-200 px-3 py-2">
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-slate-800">{{ a.name }}</p>
                <p class="text-xs" :class="a.dest_code ? 'font-mono text-slate-500' : 'text-amber-700'">{{ a.dest_code || t('incentive.st.noDest') }}</p>
              </div>
              <select v-model="form.schemes[a.wilayah_id]" class="input w-36 py-1.5 text-sm" :aria-label="a.name" :data-testid="`incentive-scheme-${a.wilayah_id}`">
                <option value="kpi">{{ t('incentive.scheme.kpi') }}</option>
                <option value="sla">{{ t('incentive.scheme.sla') }}</option>
              </select>
            </div>
          </div>
        </section>

        <!-- KPI matrix -->
        <section>
          <div class="mb-2 flex items-center justify-between gap-3">
            <h4 class="text-sm font-semibold text-slate-800">{{ t('incentive.st.matrix') }}</h4>
            <button v-if="!readOnly" type="button" class="flex items-center gap-1 text-xs font-semibold text-brand-700 hover:underline" @click="resetMatrix">
              <RotateCcw :size="13" /> {{ t('incentive.st.resetDefaults') }}
            </button>
          </div>
          <!-- Same layout as the MATRICS sheet: one column per tier (up to TIER 3), condition + FEE. -->
          <div class="overflow-x-auto rounded-xl border border-slate-200" data-testid="incentive-matrix">
            <table class="w-full border-collapse text-center text-xs">
              <thead>
                <tr>
                  <th class="w-28 border border-slate-200 bg-white" />
                  <th v-for="k in COMPONENTS" :key="k" :colspan="form.matrix.components[k].tiers.length" class="border border-slate-200 bg-[#C00000] px-2 py-1.5 font-bold text-white">{{ LABEL[k] }}</th>
                </tr>
                <tr>
                  <th class="border border-slate-200 bg-white" />
                  <template v-for="k in COMPONENTS" :key="k">
                    <th v-for="(_, i) in form.matrix.components[k].tiers" :key="i" class="border border-slate-200 bg-[#C00000] px-2 py-1 font-bold uppercase text-white">{{ t('incentive.st.tierN', { n: String(i + 1) }) }}</th>
                  </template>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th class="border border-slate-200 bg-slate-50 px-2 py-1 text-left font-semibold text-slate-600">{{ t('incentive.st.condition') }}</th>
                  <template v-for="k in COMPONENTS" :key="k">
                    <td v-for="(text, i) in conditions[k]" :key="i" class="whitespace-pre border border-slate-200 bg-neutral-100 px-2 py-1.5 font-bold text-slate-800" :data-testid="`incentive-cond-${k}-${i + 1}`">{{ text }}</td>
                  </template>
                </tr>
                <tr>
                  <th class="border border-slate-200 bg-slate-50 px-2 py-1 text-left font-semibold text-slate-600">{{ t('incentive.st.limitPct') }}</th>
                  <template v-for="k in COMPONENTS" :key="k">
                    <td v-for="(tier, i) in form.matrix.components[k].tiers" :key="i" class="min-w-[6.5rem] border border-slate-200 px-1 py-1">
                      <input
                        v-if="i < form.matrix.components[k].tiers.length - 1"
                        v-model.number="tier.limit"
                        type="number"
                        step="0.01"
                        min="0"
                        max="100"
                        class="input px-1.5 py-1 text-center text-xs"
                        :aria-label="`${LABEL[k]} ${t('incentive.st.tierN', { n: String(i + 1) })} ${t('incentive.st.limitPct')}`"
                        :data-testid="`incentive-limit-${k}-${i + 1}`"
                      />
                      <span v-else class="text-slate-400">{{ t('incentive.st.otherwise') }}</span>
                    </td>
                  </template>
                </tr>
                <tr>
                  <th class="border border-slate-200 bg-slate-50 px-2 py-1 text-left font-semibold text-slate-600">{{ t('incentive.st.fee') }}</th>
                  <template v-for="k in COMPONENTS" :key="k">
                    <td v-for="(tier, i) in form.matrix.components[k].tiers" :key="i" class="min-w-[6.5rem] border border-slate-200 px-1 py-1">
                      <input
                        v-model.number="tier.fee"
                        type="number"
                        step="1000"
                        min="0"
                        class="input px-1.5 py-1 text-center text-xs font-semibold"
                        :aria-label="`${LABEL[k]} ${t('incentive.st.tierN', { n: String(i + 1) })} ${t('incentive.st.fee')}`"
                        :data-testid="`incentive-fee-${k}-${i + 1}`"
                      />
                    </td>
                  </template>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="mt-1.5 text-xs text-slate-400">{{ t('incentive.st.bobotNote') }}</p>
          <div class="mt-3 grid gap-3 sm:grid-cols-3">
            <label class="text-xs text-slate-600">{{ t('incentive.st.gatePct') }}<input v-model.number="form.matrix.gate" type="number" step="0.01" class="input py-1.5 text-sm" data-testid="incentive-gate" /></label>
            <div class="text-xs text-slate-600">
              {{ t('incentive.st.codRule') }}
              <div class="mt-1 flex gap-2">
                <input v-model.number="form.matrix.codMin" type="number" step="0.01" class="input py-1.5 text-sm" :aria-label="t('incentive.st.minCodPct')" :title="t('incentive.st.minCodPct')" />
                <input v-model.number="form.matrix.codAmount" type="number" step="1000" class="input py-1.5 text-sm" :aria-label="t('incentive.st.amount')" :title="t('incentive.st.amount')" />
              </div>
            </div>
          </div>
          <div class="mt-3 grid gap-3 sm:grid-cols-2">
            <div class="rounded-xl border border-slate-200 p-3">
              <p class="mb-2 text-xs font-semibold text-slate-700">{{ t('incentive.st.slaScheme') }}</p>
              <div v-for="(x, i) in form.matrix.slaScheme" :key="i" class="mb-1 flex gap-2">
                <input v-model.number="x.min" type="number" step="0.01" class="input py-1 text-sm" :aria-label="t('incentive.st.minSlaPct')" :title="t('incentive.st.minSlaPct')" />
                <input v-model.number="x.amount" type="number" step="1000" class="input py-1 text-sm" :aria-label="t('incentive.st.amount')" :title="t('incentive.st.amount')" />
              </div>
            </div>
            <div class="rounded-xl border border-slate-200 p-3">
              <p class="mb-2 text-xs font-semibold text-slate-700">{{ t('incentive.st.districtDefault') }}</p>
              <div v-for="(x, i) in form.matrix.district" :key="i" class="mb-1 flex gap-2">
                <input v-model.number="x.min" type="number" step="0.01" class="input py-1 text-sm" :aria-label="t('incentive.st.minSlaPct')" :title="t('incentive.st.minSlaPct')" />
                <input v-model.number="x.amount" type="number" step="1000" class="input py-1 text-sm" :aria-label="t('incentive.st.amount')" :title="t('incentive.st.amount')" />
              </div>
            </div>
          </div>
          <label class="mt-3 block text-xs text-slate-600">{{ t('incentive.st.notes') }}<textarea v-model="form.matrix.notes" class="input min-h-[60px] text-sm" /></label>
        </section>

        <!-- DISTRIC COORD -->
        <section>
          <div class="mb-2 flex items-center justify-between gap-3">
            <h4 class="text-sm font-semibold text-slate-800">{{ t('incentive.st.coordinators') }}</h4>
            <button v-if="!readOnly" type="button" class="btn btn-secondary px-3 py-1 text-xs" data-testid="incentive-add-coordinator" @click="addCoordinator"><Plus :size="14" /> {{ t('incentive.st.addCoordinator') }}</button>
          </div>
          <div class="space-y-3">
            <div v-for="(c, ci) in form.coordinators" :key="ci" class="rounded-xl border border-slate-200 p-3" data-testid="incentive-coordinator">
              <div class="flex flex-wrap items-end gap-2">
                <label class="min-w-[220px] flex-1 text-xs text-slate-600">{{ t('incentive.st.coordinatorName') }}<input v-model="c.name" class="input py-1.5 text-sm" maxlength="200" /></label>
                <label class="w-40 text-xs text-slate-600">{{ t('incentive.st.tier1') }}
                  <span class="flex gap-1"><input v-model.number="c.t1" type="number" step="0.01" class="input py-1.5 text-sm" /><input v-model.number="c.a1" type="number" step="1000" class="input py-1.5 text-sm" /></span>
                </label>
                <label class="w-40 text-xs text-slate-600">{{ t('incentive.st.tier2') }}
                  <span class="flex gap-1"><input v-model.number="c.t2" type="number" step="0.01" class="input py-1.5 text-sm" /><input v-model.number="c.a2" type="number" step="1000" class="input py-1.5 text-sm" /></span>
                </label>
                <button v-if="!readOnly" type="button" class="rounded-lg p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600" :aria-label="t('incentive.st.removeCoordinator', { name: c.name })" @click="form.coordinators.splice(ci, 1)"><Trash2 :size="16" /></button>
              </div>
              <p class="mt-2 text-xs text-slate-500">{{ t('incentive.st.geraiCount', { count: formatNumber(c.hub_ids.length) }) }}</p>
              <div class="mt-1 max-h-40 space-y-2 overflow-auto rounded-lg bg-slate-50 p-2">
                <div v-for="g in hubGroups" :key="g.name">
                  <p class="text-[11px] font-semibold uppercase text-slate-400">{{ g.name }}</p>
                  <div class="flex flex-wrap gap-1.5">
                    <label
                      v-for="h in g.hubs"
                      :key="h.id"
                      class="flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs"
                      :class="c.hub_ids.includes(h.id) ? 'border-brand-400 bg-brand-50 text-brand-800' : owner.has(h.id) ? 'border-slate-200 text-slate-300' : 'border-slate-200 bg-white text-slate-600'"
                    >
                      <input type="checkbox" class="rounded border-slate-300" :checked="c.hub_ids.includes(h.id)" :disabled="owner.has(h.id) && owner.get(h.id) !== ci" @change="toggleHub(ci, h.id)" />
                      {{ h.hub }}
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- ASSCORD -->
        <section>
          <h4 class="mb-2 text-sm font-semibold text-slate-800">{{ t('incentive.st.asscord') }}</h4>
          <div class="max-h-48 space-y-2 overflow-auto rounded-xl border border-slate-200 p-3">
            <div v-for="g in hubGroups" :key="g.name">
              <p class="text-[11px] font-semibold uppercase text-slate-400">{{ g.name }}</p>
              <div class="flex flex-wrap gap-1.5">
                <label
                  v-for="h in g.hubs"
                  :key="h.id"
                  class="flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs"
                  :class="form.asscord.has(h.id) ? 'border-amber-400 bg-amber-50 text-amber-800' : 'border-slate-200 text-slate-600'"
                  :data-testid="`incentive-asscord-${h.id}`"
                >
                  <input type="checkbox" class="rounded border-slate-300" :checked="form.asscord.has(h.id)" @change="toggleAsscord(h.id)" />
                  {{ h.hub }}
                </label>
              </div>
            </div>
          </div>
        </section>

        <p v-if="error" class="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" data-testid="incentive-settings-error">{{ error }}</p>
      </fieldset>
      </div>

      <div class="flex justify-end gap-2 border-t border-slate-200 px-5 py-3">
        <button type="button" class="btn btn-ghost" @click="emit('close')">{{ t('common.cancel') }}</button>
        <LoadingButton v-if="!readOnly" class="btn btn-primary" :loading-text="t('common.saving')" :loading="save.pending" data-testid="incentive-settings-save" @click="save.run()">{{ t('common.save') }}</LoadingButton>
      </div>
    </div>
  </div>
</template>
