/**
 * Scan sounds for 3PL Loader → Scan resi (unit-tested in tests/test-loader-scan.js
 * with fake browser APIs; tests/e2e-loader-scan.mjs checks them in Chrome).
 *
 *   success(cabang)  ALWAYS says the cabang name ("Kartini"):
 *                      1. the RECORDED voice of that cabang (sounds/cabang/kartini.mp3,
 *                         listed by GET /api/loader-scan/sounds) — decoded with Web
 *                         Audio, levelled to one loudness (LOUDNESS) and made crisp
 *                         (rumble cut, presence lift, compressor) so every cabang
 *                         sounds equally clear and firm over warehouse noise;
 *                         Web Audio unavailable → the same file in an <audio> element;
 *                      2. no recording / it cannot load or play → the name is SPOKEN
 *                         by the most natural Indonesian voice of the device
 *                         (pickVoice: "Natural" / "Online" / "Google" voices first,
 *                         slightly slower, full volume);
 *                      3. only when the device can neither play nor speak: a chime.
 *   failure()        "tet tot": two short, loud square-wave tones (high → low).
 *
 * Rules:
 *   - one sound at a time: a new sound stops the one still playing, so fast
 *     scanning never piles sounds up;
 *   - never throws and never leaves a rejected promise behind (autoplay blocked,
 *     API missing, file not found → next step);
 *   - mute is stored in localStorage (MUTE_KEY), shared by every scan tab.
 */

export const MUTE_KEY = 'oneops.loaderScan.muted'

/** How a success was voiced: recording (Web Audio / <audio>), device voice, chime. */
export type SoundResult = 'muted' | 'file' | 'speech' | 'chime' | 'tone' | 'none'

// -- the browser APIs we use (small shapes, so tests can pass fakes) ----------------------
interface ParamLike { value?: number; setValueAtTime(v: number, t: number): unknown; linearRampToValueAtTime(v: number, t: number): unknown }
interface NodeLike { connect(n: unknown): unknown; disconnect?(): void }
export interface OscillatorLike extends NodeLike { type: string; frequency: ParamLike; start(t?: number): void; stop(t?: number): void }
export interface GainLike extends NodeLike { gain: ParamLike }
export interface AudioBufferLike { numberOfChannels: number; length: number; sampleRate?: number; getChannelData(i: number): Float32Array }
export interface BufferSourceLike extends NodeLike { buffer: AudioBufferLike | null; start(when?: number, offset?: number): void; stop(t?: number): void; onended?: (() => void) | null }
export interface FilterLike extends NodeLike { type: string; frequency: ParamLike; gain: ParamLike; Q: ParamLike }
export interface CompressorLike extends NodeLike { threshold: ParamLike; knee: ParamLike; ratio: ParamLike; attack: ParamLike; release: ParamLike }
export interface AudioContextLike {
  currentTime: number
  state?: string
  destination: unknown
  resume?(): Promise<unknown> | void
  createOscillator(): OscillatorLike
  createGain(): GainLike
  decodeAudioData?(data: ArrayBuffer): Promise<AudioBufferLike>
  createBufferSource?(): BufferSourceLike
  createBiquadFilter?(): FilterLike
  createDynamicsCompressor?(): CompressorLike
}
export interface AudioElementLike { play(): Promise<unknown> | void; pause(): void; currentTime: number; volume?: number; preload?: string; load?(): void }
export interface VoiceLike { lang: string; name: string; localService?: boolean; default?: boolean }
export interface UtteranceLike { text: string; lang: string; rate: number; pitch: number; volume: number; voice?: unknown }
export interface SpeechLike {
  speak(u: UtteranceLike): void
  cancel(): void
  getVoices?(): VoiceLike[]
  speaking?: boolean
  pending?: boolean
  addEventListener?(type: 'voiceschanged', fn: () => void): void
}
export interface SoundEnv {
  audioContext?: () => AudioContextLike | null
  audio?: (src: string) => AudioElementLike | null
  fetchAudio?: (src: string) => Promise<ArrayBuffer>
  speech?: () => SpeechLike | null
  utterance?: (text: string) => UtteranceLike | null
  storage?: () => Pick<Storage, 'getItem' | 'setItem'> | null
}

/** Real browser APIs, looked up when a sound plays (missing → null, never throws). */
export function browserEnv(): SoundEnv {
  const w = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null
  return {
    audioContext: () => {
      const C = w && ((w.AudioContext || w.webkitAudioContext) as (new () => AudioContextLike) | undefined)
      return C ? new C() : null
    },
    audio: (src) => {
      const A = w && (w.Audio as (new (s: string) => AudioElementLike) | undefined)
      return A ? new A(src) : null
    },
    fetchAudio: async (src) => {
      const r = await fetch(src, { credentials: 'same-origin' })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.arrayBuffer()
    },
    speech: () => (w && (w.speechSynthesis as SpeechLike)) || null,
    utterance: (text) => {
      const U = w && (w.SpeechSynthesisUtterance as (new (t: string) => UtteranceLike) | undefined)
      return U ? new U(text) : null
    },
    storage: () => {
      try {
        return w ? (w.localStorage as Storage) : null
      } catch {
        return null
      }
    },
  }
}

/** "Kab. Kartini" / "KARTINI" / " kartini " → "kartini" — same as server/loader/scanSounds.js. */
export function branchKey(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/^\s*(kab\.?|kabupaten|kota)\s+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** What the device voice says: the cabang name without "Kab." / "Kota" and extra spaces. */
export function spokenName(name: string): string {
  return String(name || '')
    .replace(/^\s*(kab\.?|kabupaten|kota)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** URL of the recording for a cabang (null = none yet → device voice). */
export function branchSoundUrl(sounds: Readonly<Record<string, string>>, cabang: string): string | null {
  const key = branchKey(cabang)
  return (key && Object.prototype.hasOwnProperty.call(sounds, key) && sounds[key]) || null
}

// -- loudness: every recording is played at the same, firm level --------------------------
export const LOUDNESS = {
  /** Target RMS of the spoken part (≈ -14 dBFS): loud and clear, not distorted. */
  targetRms: 0.2,
  /** Peaks stay under this before the compressor. */
  maxPeak: 0.98,
  /** A whisper-quiet file is lifted at most this much (noise would come up too). */
  maxGain: 8,
  /** Samples under this count as silence (left out of the RMS). */
  silence: 0.02,
} as const

/**
 * Gain that brings a recording to LOUDNESS.targetRms, limited by its peak and
 * maxGain. Silence (lead-in / tail) is ignored, so a short name with long pauses
 * is not over-amplified. Empty / silent → 1.
 */
export function loudnessGain(channels: ReadonlyArray<ArrayLike<number>>): number {
  let peak = 0
  let sum = 0
  let n = 0
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = Math.abs(ch[i])
      if (v > peak) peak = v
      if (v >= LOUDNESS.silence) {
        sum += v * v
        n++
      }
    }
  }
  if (peak <= 0 || n === 0) return 1
  const rms = Math.sqrt(sum / n)
  return Math.max(0.1, Math.min(LOUDNESS.targetRms / rms, LOUDNESS.maxPeak / peak, LOUDNESS.maxGain))
}

/**
 * Seconds of silence before the voice starts (minus a 20 ms cushion), so the
 * name is heard right away even when the file has a lead-in. 0 = start at once.
 */
export function leadInSeconds(channels: ReadonlyArray<ArrayLike<number>>, sampleRate: number): number {
  if (!(sampleRate > 0)) return 0
  let first = -1
  for (const ch of channels) {
    for (let i = 0; i < ch.length && (first < 0 || i < first); i++) {
      if (Math.abs(ch[i]) >= LOUDNESS.silence) {
        first = i
        break
      }
    }
  }
  return first <= 0 ? 0 : Math.max(0, first / sampleRate - 0.02)
}

/** Device voice for the cabang name when there is no recording (null = let the browser choose). */
export function pickVoice(voices: readonly VoiceLike[]): VoiceLike | null {
  const id = voices.filter((v) => /^id([-_]|$)/i.test(v.lang) || /indonesia/i.test(v.name))
  if (!id.length) return null
  const score = (v: VoiceLike): number =>
    (/natural|neural/i.test(v.name) ? 8 : 0) + (/online/i.test(v.name) ? 4 : 0) + (/google/i.test(v.name) ? 3 : 0) + (v.localService === false ? 2 : 0) + (/^id[-_]id$/i.test(v.lang) ? 1 : 0)
  return [...id].sort((a, b) => score(b) - score(a))[0]
}
/** Device voice settings: a bit slower than normal, full volume, natural pitch — firm, easy to catch. */
export const VOICE = { lang: 'id-ID', rate: 0.9, pitch: 1, volume: 1 } as const

/** "tet tot": two square-wave tones, high then low (Hz, start s, length s). */
export const FAIL_TONES = [
  { freq: 988, at: 0, len: 0.17 },
  { freq: 440, at: 0.22, len: 0.3 },
] as const
/** Last resort (device can neither play a file nor speak): two soft sine notes going up. */
export const OK_TONES = [
  { freq: 1047, at: 0, len: 0.1 },
  { freq: 1568, at: 0.11, len: 0.18 },
] as const

export interface ScanSound {
  success(cabang: string): Promise<SoundResult>
  failure(): SoundResult
  /** Recordings per cabang (branchKey → URL) from GET /api/loader-scan/sounds. */
  setBranchSounds(sounds: Readonly<Record<string, string>>): void
  /** Load + level the recording of the chosen cabang ahead, so the first scan answers at once. */
  preload(cabang: string): void
  /** Call from a key / click handler: lets later sounds pass the autoplay rule. */
  unlock(): void
  stop(): void
  isMuted(): boolean
  setMuted(muted: boolean): void
}

interface Decoded { buffer: AudioBufferLike; gain: number; offset: number }

export function createScanSound(env: SoundEnv = browserEnv(), opts: { branchSounds?: Readonly<Record<string, string>> } = {}): ScanSound {
  let sounds: Readonly<Record<string, string>> = opts.branchSounds ?? {}
  let ctx: AudioContextLike | null = null
  const decoded = new Map<string, Promise<Decoded | null>>()
  const elements = new Map<string, AudioElementLike>()
  let stopCurrent: Array<() => void> = []
  let seq = 0
  let voice: VoiceLike | null = null
  let voiceWatch = false

  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch {
      return fallback
    }
  }
  const quiet = (p: unknown): void => {
    if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(() => undefined)
  }
  const setParam = (p: ParamLike | undefined, v: number): void => {
    if (!p) return
    safe(() => {
      p.value = v
    }, undefined)
  }

  function audioCtx(): AudioContextLike | null {
    if (!ctx) ctx = safe(() => (env.audioContext ? env.audioContext() : null), null)
    if (ctx && ctx.state === 'suspended' && ctx.resume) quiet(safe(() => ctx!.resume!(), undefined))
    return ctx
  }

  function stop(): void {
    const list = stopCurrent
    stopCurrent = []
    for (const s of list) safe(s, undefined)
  }

  // -- 1. recording via Web Audio: decoded once, levelled, crisp ---------------------------
  function decode(src: string): Promise<Decoded | null> {
    let p = decoded.get(src)
    if (!p) {
      const c = audioCtx()
      p =
        c && c.decodeAudioData && c.createBufferSource && env.fetchAudio
          ? Promise.resolve()
              .then(() => env.fetchAudio!(src))
              .then((data) => c.decodeAudioData!(data))
              .then((buffer) => {
                const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i))
                return { buffer, gain: loudnessGain(channels), offset: leadInSeconds(channels, buffer.sampleRate ?? 0) }
              })
              .catch(() => null)
          : Promise.resolve(null)
      decoded.set(src, p)
      // A failed load may work later (file added, network back): try again next time.
      void p.then((d) => {
        if (!d) decoded.delete(src)
      })
    }
    return p
  }

  function playDecoded(d: Decoded): boolean {
    const c = audioCtx()
    if (!c || !c.createBufferSource) return false
    return safe(() => {
      const source = c.createBufferSource!()
      source.buffer = d.buffer
      const gain = c.createGain()
      gain.gain.setValueAtTime(d.gain, c.currentTime)
      const chain: NodeLike[] = [source]
      // Cut rumble / handling noise, lift the consonants, even out the level.
      if (c.createBiquadFilter) {
        const hp = c.createBiquadFilter()
        hp.type = 'highpass'
        setParam(hp.frequency, 120)
        const presence = c.createBiquadFilter()
        presence.type = 'peaking'
        setParam(presence.frequency, 3000)
        setParam(presence.Q, 1)
        setParam(presence.gain, 4)
        chain.push(hp, presence)
      }
      chain.push(gain)
      if (c.createDynamicsCompressor) {
        const comp = c.createDynamicsCompressor()
        setParam(comp.threshold, -18)
        setParam(comp.knee, 6)
        setParam(comp.ratio, 4)
        setParam(comp.attack, 0.003)
        setParam(comp.release, 0.15)
        chain.push(comp)
      }
      for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1])
      chain[chain.length - 1].connect(c.destination)
      source.start(0, d.offset)
      stopCurrent.push(() => {
        source.stop()
        for (const n of chain) if (n.disconnect) n.disconnect()
      })
      return true
    }, false)
  }

  /** One <audio> per recording (when Web Audio cannot decode it), reused. */
  function element(src: string): AudioElementLike | null {
    let el = elements.get(src) ?? null
    if (!el) {
      el = safe(() => (env.audio ? env.audio(src) : null), null)
      if (el) {
        safe(() => {
          el!.preload = 'auto'
          el!.volume = 1
        }, undefined)
        elements.set(src, el)
      }
    }
    return el
  }

  async function playElement(src: string): Promise<boolean> {
    const el = element(src)
    if (!el) return false
    stopCurrent.push(() => {
      el.pause()
      el.currentTime = 0
    })
    safe(() => {
      el.currentTime = 0
    }, undefined)
    return Promise.resolve()
      .then(() => el.play())
      .then(
        () => true,
        () => false
      )
  }

  // -- 2. device voice (no recording) --------------------------------------------------------
  function refreshVoice(s: SpeechLike): void {
    voice = safe(() => pickVoice(s.getVoices ? s.getVoices() : []), null)
    // Chrome fills the voice list later.
    if (!voiceWatch && s.addEventListener) {
      voiceWatch = true
      safe(() => s.addEventListener!('voiceschanged', () => refreshVoice(s)), undefined)
    }
  }
  function speak(text: string): boolean {
    const s = safe(() => (env.speech ? env.speech() : null), null)
    const u = s && text ? safe(() => (env.utterance ? env.utterance(text) : null), null) : null
    if (!s || !u) return false
    return safe(() => {
      if (!voice) refreshVoice(s)
      u.lang = voice ? voice.lang : VOICE.lang
      u.rate = VOICE.rate
      u.pitch = VOICE.pitch
      u.volume = VOICE.volume
      if (voice) u.voice = voice
      if (s.speaking || s.pending) s.cancel()
      s.speak(u)
      stopCurrent.push(() => s.cancel())
      return true
    }, false)
  }

  // -- 3. chime / tet-tot ---------------------------------------------------------------------
  function tones(list: ReadonlyArray<{ freq: number; at: number; len: number }>, wave: string, volume: number): boolean {
    const c = audioCtx()
    if (!c) return false
    return safe(() => {
      const t0 = c.currentTime + 0.01
      for (const n of list) {
        const osc = c.createOscillator()
        const gain = c.createGain()
        osc.type = wave
        osc.frequency.setValueAtTime(n.freq, t0 + n.at)
        // Short ramps: clear but no clicks.
        gain.gain.setValueAtTime(0.0001, t0 + n.at)
        gain.gain.linearRampToValueAtTime(volume, t0 + n.at + 0.01)
        gain.gain.setValueAtTime(volume, t0 + n.at + n.len - 0.02)
        gain.gain.linearRampToValueAtTime(0.0001, t0 + n.at + n.len)
        osc.connect(gain)
        gain.connect(c.destination)
        osc.start(t0 + n.at)
        osc.stop(t0 + n.at + n.len + 0.01)
        stopCurrent.push(() => {
          osc.stop()
          if (gain.disconnect) gain.disconnect()
        })
      }
      return true
    }, false)
  }

  function isMuted(): boolean {
    return safe(() => (env.storage ? env.storage()?.getItem(MUTE_KEY) === '1' : false), false)
  }

  return {
    async success(cabang: string): Promise<SoundResult> {
      if (isMuted()) return 'muted'
      stop()
      const mine = ++seq
      const src = branchSoundUrl(sounds, cabang)
      if (src) {
        const d = await decode(src)
        // A newer sound took over while the file was loading: that one plays, not this.
        if (mine !== seq) return 'none'
        if (d && playDecoded(d)) return 'file'
        if (await playElement(src)) return 'file'
        if (mine !== seq) return 'none'
      }
      if (speak(spokenName(cabang))) return 'speech'
      return tones(OK_TONES, 'sine', 0.22) ? 'chime' : 'none'
    },
    failure(): SoundResult {
      if (isMuted()) return 'muted'
      stop()
      ++seq
      return tones(FAIL_TONES, 'square', 0.3) ? 'tone' : 'none'
    },
    setBranchSounds(next) {
      sounds = next && typeof next === 'object' ? { ...next } : {}
    },
    preload(cabang: string): void {
      const src = branchSoundUrl(sounds, cabang)
      if (src) void decode(src)
      const s = safe(() => (env.speech ? env.speech() : null), null)
      if (s && !voice) refreshVoice(s)
    },
    unlock(): void {
      if (!isMuted()) audioCtx()
    },
    stop,
    isMuted,
    setMuted(muted: boolean): void {
      safe(() => env.storage?.()?.setItem(MUTE_KEY, muted ? '1' : '0'), undefined)
      if (muted) stop()
    },
  }
}
