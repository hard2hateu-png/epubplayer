import { createLogger } from '@/services/logging'
import { pocketService } from './pocketService'
import { splitPocket18Text } from './textChunking'
import type { GeneratedAudioResult } from './types'

const log = createLogger('tts')
const CACHE = 'epub-player-pocket18-private-v1'
const EMBEDDING_PATH = '/__epubplayer/pocket18/oct26-18m-embedding'
const REFERENCE_PROMPT_VERSION = 'pause-ended-v1'
const VOICE_PREFIX = 'pocket18-oct26:leo:'
const SAMPLE_RATE = 24000
const MAX_EMBEDDING_FLOATS = 512 * 160

/** The reference hash makes audio from a replacement voice distinct without uploading anything. */
export async function pocket18ReferenceHash(reference: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await reference.arrayBuffer())
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')
}
export async function getPocket18VoiceId(): Promise<string> {
  try { return VOICE_PREFIX + await pocket18ReferenceHash(await pocketService.getLeoReference()) }
  catch { return VOICE_PREFIX + 'unconfigured' }
}
function embeddingUrl() { return new URL(EMBEDDING_PATH, window.location.origin).href }
function validEmbedding(data: Float32Array) {
  return data.length >= 512 && data.length <= MAX_EMBEDDING_FLOATS && data.length % 512 === 0 && data.every(Number.isFinite)
}
async function readEmbedding(hash: string): Promise<Float32Array | undefined> {
  try {
    const response = await (await caches.open(CACHE)).match(embeddingUrl())
    if (!response || response.headers.get('X-Reference-SHA256') !== hash || response.headers.get('X-Prompt-Version') !== REFERENCE_PROMPT_VERSION) return
    const data = new Float32Array(await response.arrayBuffer())
    return validEmbedding(data) ? data : undefined
  } catch { return undefined }
}
async function saveEmbedding(hash: string, data: Float32Array) {
  if (!validEmbedding(data)) throw Error('Pocket 18M returned invalid voice data')
  try {
    await (await caches.open(CACHE)).put(embeddingUrl(), new Response(data.slice().buffer, { headers: { 'Content-Type': 'application/octet-stream', 'X-Reference-SHA256': hash, 'X-Prompt-Version': REFERENCE_PROMPT_VERSION } }))
    try { await navigator.storage?.persist?.() } catch { /* optional */ }
  } catch (error) { log.warn('Could not cache Pocket 18M voice; it will be rebuilt next time', { error }) }
}
export async function clearPocket18Embedding(): Promise<void> {
  try { await (await caches.open(CACHE)).delete(embeddingUrl()) } catch { /* optional */ }
}

/** Keep the same private speech-dense reference, but end it on a short pause.
 * Kyutai v4's end_on_pause preparation prevents every generated passage from
 * sounding like a continuation of a reference recording cut mid-utterance.
 */
export function preparePocket18Reference(channels: Float32Array[], rate: number): Float32Array {
  if (!channels.length || !rate) throw Error('Invalid voice recording')
  const length = Math.floor(Math.min(channels[0].length / rate, 42.65) * SAMPLE_RATE)
  if (length < SAMPLE_RATE) throw Error('Use at least one second of clean speech.')
  const mono = new Float32Array(length)
  for (const data of channels) {
    for (let i = 0; i < length; i++) {
      const pos = i * rate / SAMPLE_RATE, k = Math.floor(pos), f = pos - k
      mono[i] += ((data[k] || 0) * (1 - f) + (data[k + 1] || 0) * f) / channels.length
    }
  }
  const cap = Math.min(length, 12 * SAMPLE_RATE), step = 6000
  let best = 0, bestEnergy = -1
  for (let start = 0; start + cap <= length; start += step) {
    let energy = 0
    for (let i = start; i < start + cap; i += 12) energy += mono[i] * mono[i]
    if (energy > bestEnergy) { bestEnergy = energy; best = start }
  }
  const window = mono.subarray(best, best + cap)
  const codecFrame = 1920, frame = 480 // 80ms and 20ms at 24 kHz
  const frames = Math.floor(window.length / frame)
  const rms = new Float32Array(frames)
  let peak = 0
  for (let i = 0; i < frames; i++) {
    let energy = 0
    for (let j = 0; j < frame; j++) energy += window[i * frame + j] ** 2
    rms[i] = Math.sqrt(energy / frame)
    peak = Math.max(peak, rms[i])
  }
  if (peak <= 1e-8) throw Error('The voice recording contains no audible speech.')
  const floor = peak * 10 ** (-35 / 20)
  // Leave one full codec frame for silence. Prefer an actual quiet gap in the
  // final second of the window; otherwise fade into the appended pause.
  const maxEnd = Math.min(frames, Math.floor((12 * SAMPLE_RATE - codecFrame) / frame))
  let endFrame = maxEnd
  while (endFrame > 0 && rms[endFrame - 1] <= floor) endFrame--
  if (endFrame === maxEnd) {
    for (let k = maxEnd - 3; k >= Math.max(1, maxEnd - 50); k--) {
      if (rms[k] <= floor && rms[k + 1] <= floor && rms[k + 2] <= floor) {
        endFrame = k
        break
      }
    }
  }
  if (endFrame <= 0) throw Error('The voice recording contains no audible speech.')
  const end = endFrame * frame
  const aligned = new Float32Array(Math.ceil((end + codecFrame) / codecFrame) * codecFrame)
  aligned.set(window.subarray(0, end))
  const fade = Math.min(frame, end)
  for (let i = 0; i < fade; i++) aligned[end - fade + i] *= 1 - i / Math.max(1, fade - 1)
  return aligned
}
async function decodeReference(blob: Blob): Promise<Float32Array> {
  const AudioCtor = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtor) throw Error('Web Audio is unavailable on this device')
  const context = new AudioCtor()
  try {
    const audio = await context.decodeAudioData(await blob.arrayBuffer())
    return preparePocket18Reference(Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index)), audio.sampleRate)
  } finally { await context.close().catch(() => {}) }
}

type WorkerResult = { embedding?: Float32Array; wav?: ArrayBuffer; duration?: number; seconds?: number; rtfx?: number; firstMs?: number }
type Pending = { resolve: (result: WorkerResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
function abortError() { return new DOMException('Pocket 18M cancelled', 'AbortError') }

class Pocket18Service {
  private worker: Worker | null = null
  private pending = new Map<number, Pending>()
  private counter = 0
  private lifecycle = 0
  private epoch = 0
  private activeVoiceId: string | null = null
  private initPromise: Promise<void> | null = null
  private ready = false
  private tail: Promise<void> = Promise.resolve()
  private audioCallback?: (audio: GeneratedAudioResult) => void
  private progressCallback?: (status: string, progress?: number) => void
  private errorCallback?: (error: string) => void
  private readyCallback?: () => void

  initialize(): Promise<void> {
    if (this.ready && this.worker) return Promise.resolve()
    if (this.initPromise) return this.initPromise
    const life = this.lifecycle
    const work = this.initializeImpl(life)
    this.initPromise = work
    return work.finally(() => { if (this.initPromise === work) this.initPromise = null })
  }

  private async initializeImpl(life: number): Promise<void> {
    try {
      this.progressCallback?.('Loading Pocket 18M…', 0)
      const reference = await pocketService.getLeoReference()
      const hash = await pocket18ReferenceHash(reference)
      const embedding = await readEmbedding(hash)
      const pcm = embedding ? undefined : await decodeReference(reference)
      if (life !== this.lifecycle) throw abortError()
      const worker = new Worker(new URL('/pocket18/worker.mjs', window.location.origin), { type: 'module', name: 'pocket18-leo' })
      this.worker = worker
      worker.onmessage = ({ data }) => {
        if (this.worker !== worker) return
        if (data.type === 'progress') { this.progressCallback?.(String(data.text)); return }
        const request = this.pending.get(data.id)
        if (!request) return
        this.pending.delete(data.id); clearTimeout(request.timer)
        if (data.type === 'result') request.resolve(data)
        else request.reject(data.aborted ? abortError() : Error(data.message || 'Pocket 18M failed'))
      }
      worker.onerror = event => { if (this.worker === worker) this.failWorker(Error(event.message || 'Pocket 18M worker stopped')) }
      const payload = embedding ? { embedding } : { reference: pcm }
      const transfer = embedding ? [embedding.buffer] : pcm ? [pcm.buffer] : []
      const result = await this.request('init', payload, transfer, 300_000)
      if (life !== this.lifecycle || this.worker !== worker) throw abortError()
      if (result.embedding) await saveEmbedding(hash, result.embedding)
      if (life !== this.lifecycle || this.worker !== worker) throw abortError()
      this.activeVoiceId = VOICE_PREFIX + hash
      this.ready = true
      this.progressCallback?.('Pocket 18M ready', 100)
      this.readyCallback?.()
    } catch (error) {
      if (life === this.lifecycle) {
        this.failWorker(error instanceof Error ? error : Error(String(error)))
      }
      throw error
    }
  }

  private request(type: string, payload: object, transfer: Transferable[], timeout: number): Promise<WorkerResult> {
    const worker = this.worker
    if (!worker) return Promise.reject(Error('Pocket 18M worker is not ready'))
    const id = ++this.counter
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.failWorker(Error('Pocket 18M timed out. Try Play again.'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try { worker.postMessage({ id, type, ...payload }, transfer) }
      catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error) }
    })
  }

  async generateChunk(text: string, chunkIndex: number, requestedVoiceId?: string): Promise<GeneratedAudioResult> {
    const epoch = this.epoch
    const run = async () => {
      if (epoch !== this.epoch) throw abortError()
      await this.initialize()
      if (epoch !== this.epoch) throw abortError()
      if (requestedVoiceId && requestedVoiceId !== this.activeVoiceId) {
        throw Error('Leo reference changed. Select Pocket 18M again in Settings to refresh the voice.')
      }
      const result = await this.request('generate', { text }, [], 90_000)
      if (epoch !== this.epoch) throw abortError()
      if (!(result.wav instanceof ArrayBuffer) || !result.duration || result.duration <= 0) throw Error('No Pocket 18M audio generated')
      const audio = { requestId: `pocket18_${this.counter}`, blob: new Blob([result.wav], { type: 'audio/wav' }), duration: result.duration, chunkIndex, text }
      log.debug('Pocket 18M audio generated', { rtfx: result.rtfx, firstMs: result.firstMs, seconds: result.seconds })
      this.audioCallback?.(audio)
      return audio
    }
    const promise = this.tail.then(run, run)
    this.tail = promise.then(() => undefined, () => undefined)
    return promise
  }
  splitIntoChunks(text: string) { return splitPocket18Text(text) }
  cancelAll() { this.epoch++; this.worker?.postMessage({ type: 'cancel' }) }
  destroy() { this.reset(abortError()) }
  private failWorker(error: Error) { this.reset(error); this.errorCallback?.(error.message); log.error('Pocket 18M worker failed', error) }
  private reset(error: Error) {
    this.lifecycle++; this.epoch++
    this.worker?.terminate(); this.worker = null
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error) }
    this.pending.clear(); this.activeVoiceId = null; this.ready = false; this.initPromise = null
  }
  onAudio(cb: (audio: GeneratedAudioResult) => void) { this.audioCallback = cb }
  onProgress(cb: (status: string, progress?: number) => void) { this.progressCallback = cb }
  onError(cb: (error: string) => void) { this.errorCallback = cb }
  onReady(cb: () => void) { this.readyCallback = cb }
}
export const pocket18Service = new Pocket18Service()
