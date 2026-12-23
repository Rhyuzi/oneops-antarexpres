/**
 * AX Core — display identity of the app (AntarXpress Internal Suite).
 * Only the look changes: the repo, API routes, auth and permissions keep the
 * OneOps names. Texts live in i18n (common.appName / common.appSuite).
 *
 * BRAND_ASSET_VERSION is the cache-buster of every icon URL. Bump it together
 * with index.html and public/site.webmanifest after re-running
 * scripts/build-icons.mjs (source: scripts/assets/ax-core-source.webp), so browsers (Brave keeps favicons hard) load the
 * new files. tests/test-brand.js keeps the three in step.
 */
export const BRAND_ASSET_VERSION = '20261223-2'

/** The "A" speed mark of the official logo on its red tile: sidebar, login, favicons. */
export const BRAND_MARK_URL = `/brand/ax-core-mark.png?v=${BRAND_ASSET_VERSION}`

/** Full official logo (tile with AX CORE / ANTARXPRESS). */
export const BRAND_LOGO_URL = `/brand/ax-core-logo.png?v=${BRAND_ASSET_VERSION}`
