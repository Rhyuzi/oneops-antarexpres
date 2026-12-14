/**
 * Spoken alerts of the Ops SLA Check — always words in Indonesian, whatever the
 * UI language ("Wajib delivered", "Bisa dipending", "SLA tidak cocok dengan tempat").
 *
 * Each phrase uses the first way that works on this computer:
 *   1. the recording of the phrase: src/assets/sounds/ops/<status>.(wav|mp3),
 *      handed over by useRecordings() — the same clear voice on every computer;
 *   2. an Indonesian voice of the browser / Windows;
 *   3. any other voice reading the Indonesian words (wrong accent, still words;
 *      `noIndonesianVoice` lets the page explain how to add one);
 *   4. a tone, only when the computer cannot speak at all.
 *
 * Chrome fills its voice list a moment AFTER the first request, so the list is
 * awaited (voicesReady) instead of read once. Browsers block audio until the
 * user interacts with the page: `blocked` is then true and the page offers a
 * button. Nothing here throws; every alert is also shown on screen.
 */
import { ref } from 'vue'
import { id as indonesian } from '../i18n/locales/id'
import type { OpsCounts, OpsStatus } from './opsApi'

/** Most urgent first; a bulk check says each result once, in this order. */
export const ALERT_ORDER: OpsStatus[] = ['mismatch', 'must_deliver', 'can_pending', 'out_of_range', 'incomplete', 'not_found', 'done']
export const phraseOf = (s: OpsStatus): string => indonesian.ops.say[s]

/** Results to announce; "finished" only when there is nothing else to say. */
export function alertsFor(counts: OpsCounts): OpsStatus[] {
  const present = ALERT_ORDER.filter((s) => (counts[s] ?? 0) > 0)
  return present.length > 1 ? present.filter((s) => s !== 'done') : present
}

const STORAGE_KEY = 'oneops.ops.muted'
function readMuted(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) === '1' } catch { return false }
}
export const muted = ref(readMuted())
/** The browser refused to play because the page had no click / key press yet. */
export const blocked = ref(false)
export const noIndonesianVoice = ref(false)

let recordings: Partial<Record<OpsStatus, string>> = {}
/** Files by path, e.g. { '../assets/sounds/ops/mismatch.wav': url }. */
export function useRecordings(files: Record<string, string>): void {
  recordings = {}
  for (const [path, url] of Object.entries(files)) {
    const name = (path.split('/').pop() ?? '').replace(/\.\w+$/, '') as OpsStatus
    if (ALERT_ORDER.includes(name)) recordings[name] = url
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
let generation = 0 // a newer alert (or mute) ends the one still playing
let stopAudio: (() => void) | null = null
function stop(): void {
  generation++
  stopAudio?.()
  try { window.speechSynthesis?.cancel() } catch { /* no speech on this browser */ }
}
export function setMuted(value: boolean): void {
  muted.value = value
  if (value) stop()
  try { localStorage.setItem(STORAGE_KEY, value ? '1' : '0') } catch { /* private window: not remembered */ }
}

type Outcome = 'ok' | 'blocked' | 'failed'

// --- voices ---------------------------------------------------------------------------------

const langOf = (v: SpeechSynthesisVoice): string => v.lang.toLowerCase().replace('_', '-')
/** Best Indonesian voice: the natural / online ones first. */
export function pickIndonesian(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const score = (v: SpeechSynthesisVoice): number => (/natural/i.test(v.name) ? 2 : /google/i.test(v.name) ? 1 : 0)
  return voices.filter((v) => /^(id|in)(-|$)/.test(langOf(v))).sort((a, b) => score(b) - score(a))[0] ?? null
}

let voicesLoaded: Promise<SpeechSynthesisVoice[]> | null = null
function voicesReady(): Promise<SpeechSynthesisVoice[]> {
  const synth = typeof window === 'undefined' ? undefined : window.speechSynthesis
  if (!synth) return Promise.resolve([])
  const now = synth.getVoices()
  if (now.length) return Promise.resolve(now) // always the current list: online voices may arrive later
  voicesLoaded ??= (async () => {
    for (let i = 0; i < 40 && !synth.getVoices().length; i++) await sleep(50)
    voicesLoaded = null
    return synth.getVoices()
  })()
  return voicesLoaded
}

const speaking = new Set<SpeechSynthesisUtterance>() // kept: Chrome drops the events of collected utterances
function speak(text: string, voice: SpeechSynthesisVoice): Promise<Outcome> {
  return new Promise((resolve) => {
    let started = false
    const done = (o: Outcome): void => { clearTimeout(noStart); clearTimeout(tooLong); speaking.clear(); resolve(o) }
    // An online voice without a connection may neither start nor report an error.
    const noStart = setTimeout(() => { if (!started) { window.speechSynthesis.cancel(); done('failed') } }, 2500)
    const tooLong = setTimeout(() => done('ok'), 9000)
    try {
      const u = new SpeechSynthesisUtterance(text)
      speaking.add(u)
      u.voice = voice
      u.lang = voice.lang
      u.onstart = () => { started = true }
      u.onend = () => done('ok')
      u.onerror = (e) => done(e.error === 'not-allowed' ? 'blocked' : e.error === 'canceled' || e.error === 'interrupted' ? 'ok' : 'failed')
      window.speechSynthesis.speak(u)
    } catch { done('failed') }
  })
}

// --- recordings & last-resort tone --------------------------------------------------------------

function playFile(url: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const audio = new Audio(url)
    const done = (o: Outcome): void => { stopAudio = null; resolve(o) }
    stopAudio = () => { audio.pause(); done('ok') }
    audio.onended = () => done('ok')
    audio.onerror = () => done('failed')
    audio.play().catch((err: DOMException) => done(err?.name === 'NotAllowedError' ? 'blocked' : 'failed'))
  })
}

let ctx: AudioContext | null = null
async function tone(status: OpsStatus): Promise<Outcome> {
  try {
    ctx ??= new AudioContext()
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), sleep(400)])
    if ((ctx.state as string) !== 'running') return 'blocked'
    const notes = status === 'mismatch' ? [200, 200, 200] : status === 'must_deliver' ? [660, 880, 1175] : [520, 390]
    notes.forEach((freq, i) => {
      const osc = (ctx as AudioContext).createOscillator()
      const gain = (ctx as AudioContext).createGain()
      const at = (ctx as AudioContext).currentTime + i * 0.24
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.2, at)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.2)
      osc.connect(gain).connect((ctx as AudioContext).destination)
      osc.start(at)
      osc.stop(at + 0.22)
    })
    await sleep(notes.length * 240 + 80)
    return 'ok'
  } catch { return 'failed' }
}

async function say(status: OpsStatus): Promise<Outcome> {
  const file = recordings[status]
  if (file) {
    const o = await playFile(file)
    if (o !== 'failed') return o
  }
  const voices = await voicesReady()
  const own = pickIndonesian(voices)
  noIndonesianVoice.value = !own
  const voice = own ?? voices.find((v) => langOf(v).startsWith('ms')) ?? voices.find((v) => v.default) ?? voices[0]
  if (voice) {
    const o = await speak(phraseOf(status), voice)
    if (o !== 'failed') return o
  }
  return tone(status)
}

/** Says the alerts one after the other; a newer call replaces the one still playing. */
export async function playAlerts(statuses: OpsStatus[]): Promise<void> {
  if (muted.value || !statuses.length) return
  stop()
  const mine = generation
  for (const s of statuses) {
    const o = await say(s)
    if (mine !== generation) return
    blocked.value = o === 'blocked'
    if (blocked.value) return
  }
}

/** Starts loading the voice list, so the first alert does not wait for it. */
export async function prepareVoices(): Promise<void> {
  noIndonesianVoice.value = !pickIndonesian(await voicesReady()) && !Object.keys(recordings).length
}
