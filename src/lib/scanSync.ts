/**
 * Scan resi → other tabs: the scan page writes a timestamp after every saved
 * scan; the history page (another tab) hears the `storage` event and reloads
 * its list right away instead of waiting for its 30 s refresh.
 */
export const SCAN_EVENT_KEY = 'oneops.loaderScan.lastScan'

export function announceScan(): void {
  try {
    window.localStorage.setItem(SCAN_EVENT_KEY, String(Date.now()))
  } catch {
    // storage full / blocked: the 30 s refresh still catches up
  }
}

/** Is this storage event a new scan from another tab? */
export function isScanEvent(e: Pick<StorageEvent, 'key' | 'newValue'>): boolean {
  return e.key === SCAN_EVENT_KEY && Boolean(e.newValue)
}
