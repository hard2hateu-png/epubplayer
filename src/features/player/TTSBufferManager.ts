/**
 * TTSBufferManager
 *
 * Background buffering for audio-blob TTS engines (Kokoro and Piper).
 * Runs independently of playback so it can keep generating ahead while paused.
 *
 * Design goals:
 * - Reliable: single source of truth for in-flight generation per chunk key
 * - Modular: playback can ask for a chunk, buffering can run in background
 * - Safe cancellation: stops on unload/book switch/engine switch
 * - Engine-agnostic: works with both Kokoro and Piper
 * - Explicit position: PlaybackController sets buffer target, avoiding race conditions
 */
import { createLogger } from '@/services/logging'
import { settingsRepository } from '@/services/storage/settingsRepository'
import { audioChunkRepository } from '@/services/storage'
import { ttsManager, type GeneratedAudioResult, type TTSEngine } from '@/services/tts'
import { chunkManager, type ChunkInfo } from './ChunkManager'
import type { Section } from '@/services/storage'
import { usePlayerStore } from './playerStore'

const log = createLogger('buffer')

type BufferContext = {
  bookId: string
  voiceId: string
  modelConfig: string
  sections: Section[]
  engine: TTSEngine
}

type ChunkKey = string
const POCKET_AUDIO_CACHE_VERSION = 'pocket-leo-v4-12s'
const POCKET18_AUDIO_CACHE_VERSION = 'pocket18-literary-v3'

function cacheModelConfig(ctx: BufferContext): string {
  return ctx.engine === 'pocket' ? `${ctx.modelConfig}:${POCKET_AUDIO_CACHE_VERSION}` : ctx.engine === 'pocket18' ? `${ctx.modelConfig}:${POCKET18_AUDIO_CACHE_VERSION}` : ctx.modelConfig
}

function makeChunkKey(ctx: BufferContext, chunk: ChunkInfo): ChunkKey {
  // Version Pocket audio independently so old bad WAVs are never replayed.
  return `${ctx.bookId}:${chunk.sectionIndex}:${chunk.chunkIndex}:${ctx.voiceId}:${cacheModelConfig(ctx)}:${ctx.engine}:${chunk.textHash}`
}

function isAbortError(e: unknown): boolean {
  return e instanceof DOMException ? e.name === 'AbortError' : false
}

function estimateDurationSeconds(text: string): number {
  // Heuristic: ~13 chars/sec ~= 780 chars/min (rough English TTS pacing)
  return Math.max(2, text.length / 13)
}

function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

// Neural TTS + large IndexedDB audio caches can put iOS WebKit under severe
// memory pressure. Pocket now uses ~150-char chunks on iPhone, so four target
// chunks (current + three ahead) keeps roughly the same text/audio footprint as
// the older two much-larger chunks while giving playback a deeper safety buffer.
const IOS_MAX_BUFFER_CHUNKS = 12
const IOS_POCKET_MAX_BUFFER_CHUNKS = 4

function getIOSBufferLimit(engine?: TTSEngine): number {
  return engine === 'pocket18' ? 4 : engine === 'pocket' ? IOS_POCKET_MAX_BUFFER_CHUNKS : IOS_MAX_BUFFER_CHUNKS
}

export class TTSBufferManager {
  private ctx: BufferContext | null = null
  private isRunning = false
  private abortController: AbortController = new AbortController()

  // Explicit buffer target - set by PlaybackController to avoid race conditions
  // Buffer manager will generate chunks starting from this position
  private targetSection: number = 0
  private targetChunk: number = 0

  // In-flight generation dedupe (used by both background buffering and foreground playback)
  private inFlight = new Map<ChunkKey, Promise<GeneratedAudioResult>>()

  // Lightweight session cache. This stores only string keys, never audio Blobs,
  // so repeated buffer passes do not re-query or materialize large cached audio.
  private knownCached = new Set<ChunkKey>()

  // Telemetry / debugging
  private lastError: string | null = null
  private lastBuffered: { sectionIndex: number; chunkIndex: number } | null = null
  private lastTickAt: number | null = null
  private pausedDueToStorage: boolean = false
  private lastStorage: { usage?: number; quota?: number; percent?: number } | null = null

  // Wake mechanism
  private wakeResolve: (() => void) | null = null
  private wakePromise: Promise<void> | null = null

  start(ctx: BufferContext): void {
    // Restart if context changes
    const same =
      this.ctx?.bookId === ctx.bookId &&
      this.ctx?.voiceId === ctx.voiceId &&
      this.ctx?.modelConfig === ctx.modelConfig &&
      this.ctx?.engine === ctx.engine
    if (same && this.isRunning) {
      log.debug('Buffer already running for same context')
      return
    }

    this.stop()
    this.ctx = ctx
    this.isRunning = true
    this.abortController = new AbortController()
    // Reset target position - will be set by PlaybackController via setBufferTarget()
    this.targetSection = 0
    this.targetChunk = 0
    // Reset UI buffer indicator when starting a new context
    usePlayerStore.getState().setBufferProgress(0)
    log.info('Buffer started', { bookId: ctx.bookId.slice(-20), engine: ctx.engine, voice: ctx.voiceId })
    // Note: runLoop will wait for setBufferTarget() before buffering anything useful
    void this.runLoop(this.abortController.signal)
  }

  stop(): void {
    if (this.isRunning) {
      log.info('Buffer stopped')
    }
    this.isRunning = false
    this.ctx = null
    this.abortController.abort()
    this.inFlight.clear()
    this.knownCached.clear()
    this.lastError = null
    this.lastBuffered = null
    this.lastTickAt = null
    this.pausedDueToStorage = false
    this.lastStorage = null
    this.targetSection = 0
    this.targetChunk = 0
    usePlayerStore.getState().setBufferProgress(0)
    this.wakeResolve?.()
    this.wakeResolve = null
    this.wakePromise = null
  }

  /**
   * Set the buffer target position explicitly.
   * Called by PlaybackController when:
   * - Book is loaded (after restoring saved position)
   * - Position changes (seek, advance to next chunk/section)
   * 
   * This replaces the old polling approach that read from PlaybackStateMachine,
   * which caused race conditions during book load.
   */
  setBufferTarget(sectionIndex: number, chunkIndex: number): void {
    const changed = sectionIndex !== this.targetSection || chunkIndex !== this.targetChunk
    log.debug('Buffer target set', { section: sectionIndex, chunk: chunkIndex, changed })
    this.targetSection = sectionIndex
    this.targetChunk = chunkIndex
    this.kick() // Wake the loop to start buffering from new position
  }

  /**
   * "Nudge" the background loop to recompute targets (settings changed, etc.)
   */
  kick(): void {
    this.wakeResolve?.()
    this.wakeResolve = null
    this.wakePromise = null
  }

  getStatus(): {
    running: boolean
    context: BufferContext | null
    inFlight: number
    lastBuffered: { sectionIndex: number; chunkIndex: number } | null
    lastError: string | null
    lastTickAt: number | null
    pausedDueToStorage: boolean
    storage: { usage?: number; quota?: number; percent?: number } | null
    target: { sectionIndex: number; chunkIndex: number }
  } {
    return {
      running: this.isRunning,
      context: this.ctx,
      inFlight: this.inFlight.size,
      lastBuffered: this.lastBuffered,
      lastError: this.lastError,
      lastTickAt: this.lastTickAt,
      pausedDueToStorage: this.pausedDueToStorage,
      storage: this.lastStorage,
      target: { sectionIndex: this.targetSection, chunkIndex: this.targetChunk },
    }
  }

  /**
   * Foreground helper: get (or generate) the audio for a specific chunk.
   * Ensures we never run duplicate generation for the same chunk key.
   * Works with both Kokoro and Piper engines.
   * 
   * Uses two-tier cache lookup:
   * 1. Position-specific (book + section + chunk + voice + model + textHash)
   * 2. Global text hash (textHash + voice + model) - for deduplication across positions
   */
  async getOrGenerateChunk(chunk: ChunkInfo, source: 'playback' | 'buffer' = 'playback'): Promise<GeneratedAudioResult> {
    const ctx = this.ctx
    const signal = this.abortController.signal
    if (!ctx) throw new Error('TTSBufferManager not started')
    this.assertActive(signal)

    const pos = `s${chunk.sectionIndex}c${chunk.chunkIndex}`
    const key = makeChunkKey(ctx, chunk)
    const active = this.inFlight.get(key)
    if (active) return active

    // Share the entire lookup/generation/write operation, not just inference.
    // A book or voice switch must never let an old request use the new context.
    const p = (async (): Promise<GeneratedAudioResult> => {
      const { chunk: cached, source: cacheSource } = await audioChunkRepository.getWithFallback(
        ctx.bookId, chunk.sectionIndex, chunk.chunkIndex, ctx.voiceId,
        cacheModelConfig(ctx), chunk.textHash
      )
      this.assertActive(signal)
      if (cached) {
        this.knownCached.add(key)
        const sourceLabel = cacheSource === 'textHash' ? 'GLOBAL_CACHE' : 'CACHE_HIT'
        log.debug('Cache hit', { pos, source, cacheSource: sourceLabel, duration: cached.duration })
        return {
          requestId: `cached_${Date.now()}`, blob: cached.audioBlob,
          duration: cached.duration, chunkIndex: chunk.chunkIndex, text: chunk.text,
        }
      }

      const genStart = Date.now()
      log.debug('Starting generation', { pos, source, chars: chunk.text.length })
      const audio = await ttsManager.generateChunk(chunk.text, chunk.chunkIndex, ctx.voiceId)
      this.assertActive(signal)
      log.debug('Generation complete', { pos, source, genMs: Date.now() - genStart, duration: audio.duration })
      await audioChunkRepository.save(
        ctx.bookId, chunk.sectionIndex, chunk.chunkIndex, ctx.voiceId,
        cacheModelConfig(ctx), chunk.textHash, audio.blob, audio.duration
      )
      this.assertActive(signal)
      this.knownCached.add(key)
      return audio
    })()
    this.inFlight.set(key, p)
    try { return await p }
    finally {
      // An older operation must not delete an identical key from a new session.
      if (this.inFlight.get(key) === p) this.inFlight.delete(key)
    }
  }

  private assertActive(signal: AbortSignal): void {
    if (signal.aborted || signal !== this.abortController.signal || !this.ctx) {
      throw new DOMException('Buffer context changed', 'AbortError')
    }
  }

  private async waitForWakeOrTimeout(ms: number): Promise<void> {
    if (!this.wakePromise) {
      this.wakePromise = new Promise<void>((resolve) => {
        this.wakeResolve = resolve
      })
    }
    const wake = this.wakePromise
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([wake, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })])
    } finally {
      clearTimeout(timer)
      // A previous loop can wake after stop/start; do not clear the new loop's waiter.
      if (this.wakePromise === wake) {
        this.wakeResolve = null
        this.wakePromise = null
      }
    }
  }

  private async getStoragePercentUsed(): Promise<{ usage?: number; quota?: number; percent?: number }> {
    try {
      const nav = navigator as unknown as { storage?: { estimate?: () => Promise<{ usage?: number; quota?: number }> } }
      const estimate = await nav.storage?.estimate?.()
      const usage = estimate?.usage
      const quota = estimate?.quota
      const percent =
        typeof usage === 'number' && typeof quota === 'number' && quota > 0 ? (usage / quota) * 100 : undefined
      return { usage, quota, percent }
    } catch {
      return {}
    }
  }

  private async ensureSectionLoaded(sectionIndex: number, signal: AbortSignal): Promise<void> {
    this.assertActive(signal)
    if (chunkManager.isSectionLoaded(sectionIndex)) return
    const section = this.ctx?.sections?.[sectionIndex]
    if (!section) return
    await chunkManager.loadSection(sectionIndex, section.textContent, signal)
    this.assertActive(signal)
  }

  private async computeTargetChunks(signal: AbortSignal): Promise<ChunkInfo[]> {
    this.assertActive(signal)
    const ctx = this.ctx!

    // NOTE: We intentionally keep this tolerant to older stored settings.
    // (If a user has an older DB without bufferAheadMode, we fall back.)
    const settings = await settingsRepository.getAll()
    this.assertActive(signal)
    const mode = (settings as { bufferAheadMode?: 'minutes' | 'chapter' | 'book' }).bufferAheadMode ?? 'minutes'
    const minutes = settings.bufferAheadMinutes

    // Use explicit target position set by PlaybackController (not state machine)
    const startSection = this.targetSection
    const startChunk = this.targetChunk

    // Always ensure at least current section is loaded
    await this.ensureSectionLoaded(startSection, signal)

    const chunks: ChunkInfo[] = []
    const allSections = ctx.sections
    if (allSections.length === 0) return []

    const pushFrom = async (sectionIndex: number, fromChunkIndex: number, limit?: number) => {
      await this.ensureSectionLoaded(sectionIndex, signal)
      const count = chunkManager.getSectionChunkCount(sectionIndex)
      let added = 0
      for (let i = fromChunkIndex; i < count; i++) {
        if (limit !== undefined && added >= limit) break
        const c = chunkManager.getChunk({ sectionIndex, chunkIndex: i })
        if (c) {
          chunks.push(c)
          added++
        }
      }
    }

    if (mode === 'chapter') {
      // Desktop can honor full-chapter buffering. On iOS, cap the look-ahead so
      // Supertonic + cached WAV data cannot steadily push WebKit into a reload.
      const iosLimit = isIOSDevice() ? getIOSBufferLimit(this.ctx?.engine) : undefined
      await pushFrom(startSection, startChunk, iosLimit)

      if (iosLimit !== undefined && chunks.length >= iosLimit) {
        return chunks
      }
      
      // CROSS-CHAPTER LOOKAHEAD: keep a few chunks ready for a seamless rollover.
      const remainingIOSSlots = iosLimit === undefined ? 5 : Math.max(0, iosLimit - chunks.length)
      const LOOKAHEAD_CHUNKS = iosLimit === undefined ? 5 : Math.min(3, remainingIOSSlots)
      const nextSection = startSection + 1
      if (LOOKAHEAD_CHUNKS > 0 && nextSection < allSections.length) {
        await pushFrom(nextSection, 0, LOOKAHEAD_CHUNKS)
      }
      
      return chunks
    }

    if (mode === 'book') {
      if (isIOSDevice()) {
        await pushFrom(startSection, startChunk, getIOSBufferLimit(this.ctx?.engine))
        return chunks
      }

      await pushFrom(startSection, startChunk)
      for (let s = startSection + 1; s < allSections.length; s++) {
        await pushFrom(s, 0)
      }
      return chunks
    }

    // mode === 'minutes'
    // Accumulate until target seconds is reached (heuristic; avoids per-chunk IndexedDB reads).
    const targetSeconds = Math.max(0, minutes) * 60
    const maxIOSChunks = isIOSDevice() ? getIOSBufferLimit(this.ctx?.engine) : Number.POSITIVE_INFINITY
    let acc = 0

    const addChunk = (c: ChunkInfo) => {
      chunks.push(c)
      acc += estimateDurationSeconds(c.text)
    }

    // Walk forward until we hit the time target or end-of-book
    for (let s = startSection; s < allSections.length; s++) {
      const from = s === startSection ? startChunk : 0
      await this.ensureSectionLoaded(s, signal)
      const count = chunkManager.getSectionChunkCount(s)
      for (let i = from; i < count; i++) {
        const c = chunkManager.getChunk({ sectionIndex: s, chunkIndex: i })
        if (!c) continue
        addChunk(c)
        if (acc >= targetSeconds || chunks.length >= maxIOSChunks) return chunks
      }
    }

    // Even in minutes mode, ensure we have cross-chapter lookahead
    // if we're near the end of current section
    const currentSectionChunkCount = chunkManager.getSectionChunkCount(startSection)
    const chunksRemainingInSection = currentSectionChunkCount - startChunk
    const NEAR_END_THRESHOLD = 5
    const nextSection = startSection + 1
    
    if (chunksRemainingInSection <= NEAR_END_THRESHOLD && nextSection < allSections.length) {
      // Check if we already have chunks from next section
      const hasNextSection = chunks.some(c => c.sectionIndex === nextSection)
      if (!hasNextSection) {
        await pushFrom(nextSection, 0, NEAR_END_THRESHOLD)
      }
    }

    return chunks
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    log.debug('Buffer loop started')
    let loopCount = 0
    
    try {
      while (this.isRunning && this.ctx && signal === this.abortController.signal && !signal.aborted) {
        try {
          loopCount++
          this.lastTickAt = Date.now()

          // Check if TTS is ready - if not, wait
          if (!ttsManager.getIsReady()) {
            if (ttsManager.getIsLoading()) {
              log.debug('Waiting for TTS to initialize', { loopCount })
            }
            await this.waitForWakeOrTimeout(500)
            continue
          }

          // Storage-aware backoff: if we're near quota, pause buffering to avoid blowing up storage.
          // (We keep playback working; it will still generate on-demand if needed.)
          const storage = await this.getStoragePercentUsed()
          this.assertActive(signal)
          this.lastStorage = storage
          const percent = storage.percent
          // Conservative threshold; we can make this configurable later.
          if (typeof percent === 'number' && percent >= 92) {
            this.pausedDueToStorage = true
            log.debug('Storage full, pausing buffer', { loopCount, storagePercent: percent })
            await this.waitForWakeOrTimeout(10_000)
            continue
          }
          this.pausedDueToStorage = false

          const target = await this.computeTargetChunks(signal)
          this.assertActive(signal)
          const ctx = this.ctx!

          // Find the first missing chunk without loading cached audio Blobs into
          // memory. The old section snapshot path could materialize hundreds of
          // MB of WAV data on every buffer pass and trigger iOS WebKit reloads.
          let nextMissing: ChunkInfo | null = null
          let cachedCount = 0

          for (const c of target) {
            const key = makeChunkKey(ctx, c)
            if (this.knownCached.has(key)) {
              cachedCount++
              continue
            }

            const exists = await audioChunkRepository.existsWithFallback(
              ctx.bookId,
              c.sectionIndex,
              c.chunkIndex,
              ctx.voiceId,
              cacheModelConfig(ctx),
              c.textHash
            )

            this.assertActive(signal)
            if (exists) {
              this.knownCached.add(key)
              cachedCount++
              continue
            }

            nextMissing = c
            break
          }

          if (!nextMissing) {
            // Nothing to do; sleep until kicked or periodic wake
            if (loopCount === 1 || loopCount % 10 === 0) {
              log.debug('Buffer caught up', { loopCount, targetSection: this.targetSection, targetChunk: this.targetChunk, cached: cachedCount, total: target.length })
            }
            await this.waitForWakeOrTimeout(2000)
            continue
          }

          // Log what we're buffering vs what playback needs
          log.debug('Buffering next chunk', { loopCount, targetSection: this.targetSection, targetChunk: this.targetChunk, nextSection: nextMissing.sectionIndex, nextChunk: nextMissing.chunkIndex, cached: cachedCount, total: target.length })
          
          // Generate sequentially (worker already queues inference)
          await this.getOrGenerateChunk(nextMissing, 'buffer')
          this.assertActive(signal)
          this.lastBuffered = { sectionIndex: nextMissing.sectionIndex, chunkIndex: nextMissing.chunkIndex }
          this.lastError = null
          void this.updateBufferIndicator(signal).catch((error) => {
            if (!isAbortError(error)) log.warn('Buffer indicator update failed', error)
          })

          // Pocket's smaller requests release less temporary audio/inference data,
          // so a 250 ms breather is still conservative while letting the queue
          // refill materially faster than the old 500 ms pause after every chunk.
          const iOSBreather = isIOSDevice() ? (this.ctx?.engine === 'pocket' ? 250 : this.ctx?.engine === 'pocket18' ? 100 : 40) : 0
          await this.waitForWakeOrTimeout(iOSBreather)
        } catch (e) {
          if (signal.aborted || signal !== this.abortController.signal) {
            log.debug('Buffer loop aborted')
            return
          }
          if (isAbortError(e)) {
            // Seeking cancels an utterance, not the active book's buffering session.
            await this.waitForWakeOrTimeout(100)
            continue
          }
          this.lastError = e instanceof Error ? e.message : String(e)
          log.error('Buffer loop error', { error: this.lastError })
          await this.waitForWakeOrTimeout(1500)
        }
      }
      log.debug('Buffer loop ended')
    } finally {
      // CRITICAL: Always mark as not running when loop exits for ANY reason
      // This ensures start() will properly restart the loop if called again.
      // Without this, if the loop exits due to AbortError (e.g., from cancelAll()),
      // isRunning stays true and start() returns early without restarting.
      if (signal === this.abortController.signal) this.isRunning = false
    }
  }

  /**
   * Update the UI indicator for how far ahead we have contiguous cached audio
   * from the current position within the current section.
   */
  private async updateBufferIndicator(signal: AbortSignal): Promise<void> {
    this.assertActive(signal)
    const ctx = this.ctx!

    // Use explicit target position
    const sectionIndex = this.targetSection
    const startChunk = this.targetChunk

    await this.ensureSectionLoaded(sectionIndex, signal)
    const total = chunkManager.getSectionChunkCount(sectionIndex)
    if (total <= 0) {
      usePlayerStore.getState().setBufferProgress(0)
      return
    }

    let lastContiguous = startChunk - 1
    for (let i = startChunk; i < total; i++) {
      const chunk = chunkManager.getChunk({ sectionIndex, chunkIndex: i })
      if (!chunk) break

      const key = makeChunkKey(ctx, chunk)
      let exists = this.knownCached.has(key)
      if (!exists) {
        exists = await audioChunkRepository.existsWithFallback(
          ctx.bookId,
          sectionIndex,
          i,
          ctx.voiceId,
          cacheModelConfig(ctx),
          chunk.textHash
        )
        this.assertActive(signal)
        if (exists) this.knownCached.add(key)
      }

      if (!exists) break
      lastContiguous = i
    }

    const bufferedPercent = Math.max(0, Math.min(100, ((lastContiguous + 1) / total) * 100))
    if (sectionIndex === this.targetSection && startChunk === this.targetChunk) {
      usePlayerStore.getState().setBufferProgress(bufferedPercent)
    }
  }
}

export const ttsBufferManager = new TTSBufferManager()
