import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GeneratedAudioResult } from '@/services/tts'
import type { ChunkInfo } from './ChunkManager'

const mocks = vi.hoisted(() => ({
  get: vi.fn(), save: vi.fn(), generate: vi.fn(),
}))
vi.mock('@/services/logging', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }))
vi.mock('@/services/storage/settingsRepository', () => ({ settingsRepository: {} }))
vi.mock('@/services/storage', () => ({ audioChunkRepository: { getWithFallback: mocks.get, save: mocks.save } }))
vi.mock('@/services/tts', () => ({ ttsManager: { getIsReady: () => false, getIsLoading: () => false, generateChunk: mocks.generate } }))
vi.mock('./ChunkManager', () => ({ chunkManager: {} }))
vi.mock('./playerStore', () => ({ usePlayerStore: { getState: () => ({ setBufferProgress: vi.fn() }) } }))

import { TTSBufferManager } from './TTSBufferManager'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
const chunk: ChunkInfo = { sectionIndex: 0, chunkIndex: 0, text: 'A short passage.', textHash: 'hash', startOffset: 0 }
const audio: GeneratedAudioResult = { requestId: 'speech', blob: new Blob(['audio']), duration: 1, chunkIndex: 0, text: chunk.text }
const context = (bookId: string) => ({ bookId, voiceId: 'pocket:leo', modelConfig: 'q8', engine: 'pocket' as const, sections: [] })

describe('TTS buffer context isolation', () => {
  let manager: TTSBufferManager
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.get.mockResolvedValue({ chunk: undefined })
    mocks.save.mockResolvedValue(undefined)
    mocks.generate.mockResolvedValue(audio)
    manager = new TTSBufferManager()
    manager.start(context('first'))
  })
  afterEach(() => manager.stop())

  it('shares cache lookup, synthesis and cache write between playback and buffering', async () => {
    const saved = deferred<void>()
    mocks.save.mockReturnValueOnce(saved.promise)
    const a = manager.getOrGenerateChunk(chunk, 'buffer')
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1))
    const b = manager.getOrGenerateChunk(chunk, 'playback')
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(mocks.generate).toHaveBeenCalledTimes(1)
    saved.resolve(undefined)
    expect(await a).toBe(audio)
    expect(await b).toBe(audio)
  })

  it('does not synthesize an old cache miss after switching books', async () => {
    const lookup = deferred<{ chunk: undefined }>()
    mocks.get.mockReturnValueOnce(lookup.promise)
    const old = manager.getOrGenerateChunk(chunk)
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' })
    manager.start(context('second'))
    lookup.resolve({ chunk: undefined })
    await rejected
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(manager.getStatus().running).toBe(true)
  })

  it('discards stale generated audio without writing it into another book', async () => {
    const generation = deferred<GeneratedAudioResult>()
    mocks.generate.mockReturnValueOnce(generation.promise)
    const old = manager.getOrGenerateChunk(chunk)
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1))
    manager.start(context('second'))
    generation.resolve(audio)
    await rejected
    expect(mocks.save).not.toHaveBeenCalled()
    await manager.getOrGenerateChunk(chunk)
    expect(mocks.save).toHaveBeenCalledWith('second', 0, 0, 'pocket:leo', 'q8:pocket-leo-v4-12s', 'hash', audio.blob, 1)
  })

  it('never deletes a new session’s identical in-flight key when the old one finishes', async () => {
    const firstGen = deferred<GeneratedAudioResult>()
    const secondGen = deferred<GeneratedAudioResult>()
    mocks.generate.mockReturnValueOnce(firstGen.promise).mockReturnValueOnce(secondGen.promise)
    const old = manager.getOrGenerateChunk(chunk)
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1))
    manager.stop()
    manager.start(context('first'))
    const current = manager.getOrGenerateChunk(chunk)
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2))
    firstGen.resolve(audio)
    await rejected
    const shared = manager.getOrGenerateChunk(chunk)
    expect(manager.getStatus().inFlight).toBe(1)
    secondGen.resolve(audio)
    expect(await current).toBe(audio)
    expect(await shared).toBe(audio)
    expect(mocks.generate).toHaveBeenCalledTimes(2)
  })
})

describe('Pocket 18M updated audio cache', () => {
  it('does not reuse old cadence WAVs', async () => {
    vi.resetAllMocks()
    mocks.get.mockResolvedValue({chunk:undefined})
    mocks.generate.mockResolvedValue(audio)
    mocks.save.mockResolvedValue(undefined)
    const manager = new TTSBufferManager()
    manager.start({ ...context('new'), engine: 'pocket18', voiceId: 'pocket18-oct26:leo:hash' })
    try {
      await manager.getOrGenerateChunk(chunk)
      expect(mocks.get).toHaveBeenCalledWith('new', 0, 0, 'pocket18-oct26:leo:hash', 'q8:pocket18-literary-v3', 'hash')
      expect(mocks.save).toHaveBeenCalledWith('new', 0, 0, 'pocket18-oct26:leo:hash', 'q8:pocket18-literary-v3', 'hash', audio.blob, 1)
    } finally { manager.stop() }
  })
})
