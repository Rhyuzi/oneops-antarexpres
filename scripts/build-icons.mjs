/**
 * AX Core icons from the official logo (scripts/assets/ax-core-source.webp,
 * the red tile with the "A" speed mark, AX CORE and ANTARXPRESS).
 *
 *   node scripts/build-icons.mjs        (Node 18+; CHROME_PATH to override Chrome)
 *
 * Two kinds of output, both taken from the source pixels (nothing redrawn):
 *   - full logo: the tile cut out of the dark background (rounded corners
 *     transparent) → icon-512 / icon-192 (manifest), ax-core-logo.png;
 *     apple-touch-icon = the inside of the tile, full bleed (iOS rounds it).
 *   - mark: the white "A" speed mark lifted off the tile (white + alpha) and
 *     set on a red tile in the source's own colours → favicon 16 / 32 / 48
 *     (favicon.ico) and ax-core-mark.png for the sidebar / login; the
 *     AX CORE / ANTARXPRESS lettering is unreadable at those sizes.
 *
 * After running it, bump BRAND_ASSET_VERSION in src/lib/brand.ts, index.html
 * and public/site.webmanifest (tests/test-brand.js keeps them equal) so
 * browsers (Brave keeps favicons hard) fetch the new files.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const SOURCE = join(ROOT, 'scripts', 'assets', 'ax-core-source.webp')
const BRAND = join(ROOT, 'public', 'brand')
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9341
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const TARGETS = [
  { file: 'public/brand/icon-512.png', kind: 'full', size: 512 },
  { file: 'public/brand/icon-192.png', kind: 'full', size: 192 },
  { file: 'public/brand/ax-core-logo.png', kind: 'full', size: 256 },
  { file: 'public/brand/apple-touch-icon.png', kind: 'bleed', size: 180 },
  { file: 'public/brand/ax-core-mark.png', kind: 'mark', size: 128 },
  { file: 'public/brand/favicon-32.png', kind: 'mark', size: 32 },
  { file: 'public/brand/favicon-16.png', kind: 'mark', size: 16 },
]
const ICO_SIZES = [16, 32, 48]

// Runs inside the page: source pixels → PNG data URLs.
const PAGE_FN = `async (src, targets) => {
  const img = new Image();
  img.src = src;
  await img.decode();
  const W = img.naturalWidth, H = img.naturalHeight;
  const base = document.createElement('canvas');
  base.width = W; base.height = H;
  const bx = base.getContext('2d');
  bx.drawImage(img, 0, 0);
  const px = bx.getImageData(0, 0, W, H).data;
  const at = (x, y) => { const i = (y * W + x) * 4; return [px[i], px[i + 1], px[i + 2]]; };

  // 1. The tile = the strongly red pixels.
  let t = { x0: W, y0: H, x1: 0, y1: 0 };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [r, g, b] = at(x, y);
    if (r > 110 && r - g > 60 && r - b > 60) { t.x0 = Math.min(t.x0, x); t.y0 = Math.min(t.y0, y); t.x1 = Math.max(t.x1, x); t.y1 = Math.max(t.y1, y); }
  }
  const tw = t.x1 - t.x0 + 1, th = t.y1 - t.y0 + 1;

  // 2. The mark = white pixels in the upper part of the tile (the lettering starts lower).
  let m = { x0: W, y0: H, x1: 0, y1: 0 };
  const markBottom = t.y0 + Math.round(th * 0.66);
  for (let y = t.y0; y < markBottom; y++) for (let x = t.x0; x <= t.x1; x++) {
    const [r, g, b] = at(x, y);
    if (r > 200 && g > 200 && b > 200) { m.x0 = Math.min(m.x0, x); m.y0 = Math.min(m.y0, y); m.x1 = Math.max(m.x1, x); m.y1 = Math.max(m.y1, y); }
  }
  const pad = 6;
  m = { x0: m.x0 - pad, y0: m.y0 - pad, x1: m.x1 + pad, y1: m.y1 + pad };
  const mw = m.x1 - m.x0 + 1, mh = m.y1 - m.y0 + 1;
  // White + alpha from how far the green channel rises above the red tile.
  const mark = document.createElement('canvas');
  mark.width = mw; mark.height = mh;
  const mx = mark.getContext('2d');
  const md = mx.createImageData(mw, mh);
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const [, g] = at(m.x0 + x, m.y0 + y);
    const a = Math.max(0, Math.min(1, (g - 70) / (225 - 70)));
    const i = (y * mw + x) * 4;
    md.data[i] = md.data[i + 1] = md.data[i + 2] = 255;
    md.data[i + 3] = Math.round(a * 255);
  }
  mx.putImageData(md, 0, 0);

  // Tile colours of the source (top-left and bottom-right, away from the mark).
  const avg = (fx, fy) => {
    let s = [0, 0, 0], n = 0;
    const cx = Math.round(t.x0 + tw * fx), cy = Math.round(t.y0 + th * fy);
    for (let y = cy - 6; y <= cy + 6; y++) for (let x = cx - 6; x <= cx + 6; x++) { const c = at(x, y); s = s.map((v, k) => v + c[k]); n++; }
    return 'rgb(' + s.map((v) => Math.round(v / n)).join(',') + ')';
  };
  const c0 = avg(0.14, 0.14), c1 = avg(0.86, 0.86);

  /** Downscale in halving steps: crisp small icons from a large source. */
  const scaled = (srcCanvas, sx, sy, sw, sh, size) => {
    let cur = document.createElement('canvas');
    cur.width = sw; cur.height = sh;
    cur.getContext('2d').drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    while (cur.width / 2 >= size) {
      const nx = document.createElement('canvas');
      nx.width = Math.round(cur.width / 2); nx.height = Math.round(cur.height / 2);
      const c = nx.getContext('2d'); c.imageSmoothingQuality = 'high';
      c.drawImage(cur, 0, 0, nx.width, nx.height);
      cur = nx;
    }
    return cur;
  };
  const out = {};
  for (const tg of targets) {
    const s = tg.size;
    const cv = document.createElement('canvas');
    cv.width = s; cv.height = s;
    const c = cv.getContext('2d');
    c.imageSmoothingQuality = 'high';
    if (tg.kind === 'full') {
      // A hair inside the tile edge, so none of the dark background / outer rim remains.
      const e = Math.round(tw * 0.012);
      c.drawImage(scaled(base, t.x0 + e, t.y0 + e, tw - 2 * e, th - 2 * e, s), 0, 0, s, s);
      // Cut the rounded tile out of the dark background.
      c.globalCompositeOperation = 'destination-in';
      c.beginPath(); c.roundRect(0, 0, s, s, s * 0.2); c.fill();
    } else if (tg.kind === 'bleed') {
      const inset = Math.round(tw * 0.07);
      c.drawImage(scaled(base, t.x0 + inset, t.y0 + inset, tw - 2 * inset, th - 2 * inset, s), 0, 0, s, s);
    } else {
      const grad = c.createLinearGradient(0, 0, s, s);
      grad.addColorStop(0, c0); grad.addColorStop(1, c1);
      c.fillStyle = grad;
      c.beginPath(); c.roundRect(0, 0, s, s, s * 0.22); c.fill();
      const box = s * (s <= 32 ? 0.86 : 0.76);
      const k = Math.min(box / mw, box / mh);
      const w = mw * k, h = mh * k;
      c.drawImage(scaled(mark, 0, 0, mw, mh, Math.max(w, h)), (s - w) / 2, (s - h) / 2, w, h);
    }
    out[tg.file] = cv.toDataURL('image/png').split(',')[1];
  }
  return { out, tile: t, mark: m, colors: [c0, c1] };
}`

const profile = mkdtempSync(join(tmpdir(), 'axcore-icons-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', 'about:blank'], { stdio: 'ignore' })
let ws
let seq = 0
const pend = new Map()
const send = (method, params = {}) => {
  const i = ++seq
  ws.send(JSON.stringify({ id: i, method, params }))
  return new Promise((res, rej) => pend.set(i, { res, rej }))
}
async function connect() {
  let url
  for (let i = 0; i < 50 && !url; i++) {
    try {
      url = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl
    } catch {}
    if (!url) await sleep(200)
  }
  if (!url) throw new Error(`Chrome not reachable (${CHROME})`)
  ws = new WebSocket(url)
  await new Promise((r) => ws.addEventListener('open', r, { once: true }))
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data)
    if (d.id && pend.has(d.id)) {
      const p = pend.get(d.id)
      pend.delete(d.id)
      d.error ? p.rej(new Error(d.error.message)) : p.res(d.result)
    }
  })
  await send('Runtime.enable')
}

/** ICO container with PNG entries (every current browser). */
function ico(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const dir = Buffer.alloc(16 * images.length)
  let offset = 6 + dir.length
  images.forEach(({ size, png }, i) => {
    const o = i * 16
    dir.writeUInt8(size >= 256 ? 0 : size, o)
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1)
    dir.writeUInt16LE(1, o + 4)
    dir.writeUInt16LE(32, o + 6)
    dir.writeUInt32LE(png.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += png.length
  })
  return Buffer.concat([header, dir, ...images.map((x) => x.png)])
}

try {
  await connect()
  const src = `data:image/webp;base64,${readFileSync(SOURCE).toString('base64')}`
  const icoTargets = ICO_SIZES.map((size) => ({ file: `ico-${size}`, kind: 'mark', size }))
  const r = await send('Runtime.evaluate', {
    expression: `(${PAGE_FN})(${JSON.stringify(src)}, ${JSON.stringify([...TARGETS, ...icoTargets])})`,
    awaitPromise: true,
    returnByValue: true,
  })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
  const { out, tile, mark, colors } = r.result.value
  console.log(`  source tile ${tile.x0},${tile.y0} → ${tile.x1},${tile.y1}; mark ${mark.x0},${mark.y0} → ${mark.x1},${mark.y1}; colours ${colors.join(' → ')}`)
  for (const t of TARGETS) {
    const png = Buffer.from(out[t.file], 'base64')
    writeFileSync(join(ROOT, t.file), png)
    console.log(`  ${t.file} ${t.size}×${t.size} (${png.length} B)`)
  }
  const icoBuf = ico(ICO_SIZES.map((size) => ({ size, png: Buffer.from(out[`ico-${size}`], 'base64') })))
  writeFileSync(join(ROOT, 'public', 'favicon.ico'), icoBuf)
  console.log(`  public/favicon.ico ${ICO_SIZES.join(' + ')} (${icoBuf.length} B)`)
} finally {
  try { ws && ws.close() } catch {}
  chrome.kill()
  await sleep(300)
  try { rmSync(profile, { recursive: true, force: true }) } catch {}
}
