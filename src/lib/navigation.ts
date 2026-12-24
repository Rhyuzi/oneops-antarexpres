/**
 * OPS sidebar structure (pure; rendered by components/SidebarNav.vue,
 * unit-tested in tests/test-navigation.js).
 *
 *   (no label)            Data Warrior — urgent for many roles, always on top, on its own
 *   OPERASIONAL & SCAN    Pengecekan Ulang Nomor, Loader Kodepos, Scan resi 3PL, Riwayat scan resi,
 *                         Volume & Tier Analyzer
 *   SDM & KEUANGAN        Insentif, Data Karyawan
 *   MASTER DATA           loader reference data (+ its audit trail)
 *   MANAJEMEN AKSES       Roles & Permissions (super admin), Accounts, Audit Trail
 *
 * Sections are plain sub-labels, never collapsed. An item is shown only when
 * the (active) role has EVERY key in `requires` (super_admin has all keys) —
 * the same keys the routes check, so the menu never offers a page that would
 * refuse the user; a section with nothing visible is left out.
 */
import {
  BadgeDollarSign,
  BarChart3,
  Building2,
  Database,
  Hash,
  History,
  IdCard,
  Landmark,
  Mailbox,
  Map as MapIcon,
  MapPinned,
  ScanLine,
  ScanSearch,
  ScrollText,
  ShieldCheck,
  Users,
  Wand2,
} from 'lucide-vue-next'
import type { MessageKey } from '../i18n'

export interface NavItem {
  /** Route name. */
  name: string
  label: MessageKey
  icon: unknown
  /** Every key is needed (super_admin has all). Empty = everyone signed in. */
  requires: string[]
  superAdminOnly?: boolean
}
export interface NavSection {
  key: 'pinned' | 'operations' | 'hrFinance' | 'masterData' | 'access'
  /** null = no sub-label (the pinned Data Warrior entry). */
  label: MessageKey | null
  items: NavItem[]
}
export interface NavAccess {
  can: (key: string) => boolean
  isSuperAdmin: boolean
}

export const NAV_SECTIONS: readonly NavSection[] = [
  {
    key: 'pinned',
    label: null,
    items: [{ name: 'data-warrior', label: 'nav.dataWarrior', icon: Database, requires: ['data_warrior.view'] }],
  },
  {
    key: 'operations',
    label: 'nav.groupOperations',
    items: [
      { name: 'number-rechecking', label: 'nav.numberRechecking', icon: ScanSearch, requires: ['number_rechecking.view'] },
      { name: 'kodepos-loader', label: 'nav.kodeposLoader', icon: Wand2, requires: ['loader.view'] },
      { name: 'loader-scan', label: 'nav.loaderScan', icon: ScanLine, requires: ['scan_resi.view'] },
      // The history API sits behind the scan_resi.view mount too.
      { name: 'loader-scan-history', label: 'nav.loaderScanHistory', icon: History, requires: ['scan_resi.view', 'scan_resi.history'] },
      { name: 'volume-analyzer', label: 'nav.volumeAnalyzer', icon: BarChart3, requires: ['volume.view'] },
    ],
  },
  {
    key: 'hrFinance',
    label: 'nav.groupHrFinance',
    items: [
      { name: 'incentive', label: 'nav.incentive', icon: BadgeDollarSign, requires: ['incentive.view'] },
      { name: 'employees', label: 'nav.employees', icon: IdCard, requires: ['employee.view'] },
    ],
  },
  {
    // Loader reference data: CRUD needs master_data.manage (in the pages); the audit needs master_data.audit.
    key: 'masterData',
    label: 'nav.masterData',
    items: [
      { name: 'master-data-hubs', label: 'nav.mdHubs', icon: Building2, requires: ['master_data.view'] },
      { name: 'master-data-kota-wilayah', label: 'nav.mdKotaWilayah', icon: MapPinned, requires: ['master_data.view'] },
      { name: 'master-data-kodepos', label: 'nav.mdKodepos', icon: Mailbox, requires: ['master_data.view'] },
      { name: 'master-data-wilayah', label: 'nav.mdWilayah', icon: Landmark, requires: ['master_data.view'] },
      { name: 'master-data-cust-id', label: 'nav.mdCustId', icon: Hash, requires: ['master_data.view'] },
      { name: 'master-data-wilayah-kota', label: 'nav.mdWilayahKota', icon: MapIcon, requires: ['master_data.view'] },
      { name: 'master-data-audit', label: 'nav.mdAudit', icon: History, requires: ['master_data.view', 'master_data.audit'] },
    ],
  },
  {
    key: 'access',
    label: 'nav.accessManagement',
    items: [
      { name: 'access-management-roles', label: 'nav.rolesPermissions', icon: ShieldCheck, requires: [], superAdminOnly: true },
      { name: 'access-management-accounts', label: 'nav.accountManagement', icon: Users, requires: ['account_management.view'] },
      { name: 'audit-trail', label: 'nav.auditTrail', icon: ScrollText, requires: ['audit_trail.view'] },
    ],
  },
]

export function navItemVisible(item: NavItem, access: NavAccess): boolean {
  if (item.superAdminOnly) return access.isSuperAdmin
  return item.requires.every((k) => access.can(k))
}

/** The sidebar for this (active) role: hidden items and empty sections left out, order kept. */
export function buildNavSections(access: NavAccess, sections: readonly NavSection[] = NAV_SECTIONS): NavSection[] {
  return sections
    .map((s) => ({ ...s, items: s.items.filter((i) => navItemVisible(i, access)) }))
    .filter((s) => s.items.length > 0)
}
