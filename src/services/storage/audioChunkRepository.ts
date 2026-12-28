import { db, type AudioChunk, audioChunkId } from './db'

// Keep in sync with TTSBufferManager's Pocket cache generation version. Playback
// historically queried the plain model config first, while Pocket background
// buffering stores the safe Leo audio under this versioned model key.
const POCKET_AUDIO_CACHE_VERSION = 'pocket-leo-v4-12s'

function modelConfigCandidates(voiceId: string, modelConfig: string): string[] {
  // Do not replay cached prompts from the earlier, clipped cadence.
  if (voiceId.startsWith('pocket18-oct26:leo:') && !modelConfig.endsWith(':pocket18-literary-v3')) {
    return [`${modelConfig}:pocket18-literary-v3`]
  }
  if (voiceId === 'pocket:leo' && !modelConfig.includes(':pocket-leo-')) {
    return [modelConfig, `${modelConfig}:${POCKET_AUDIO_CACHE_VERSION}`]
  }
  return [modelConfig]
}

// ============================================================================
// Audio Chunk Repository
// ============================================================================

export const audioChunkRepository = {
  /**
   * Get a specific audio chunk by its components (position-specific lookup)
   */
  async get(
    bookId: string,
    sectionIndex: number,
    chunkIndex: number,
    voiceId: string,
    modelConfig: string,
    textHash: string
  ): Promise<AudioChunk | undefined> {
    const id = audioChunkId(bookId, sectionIndex, chunkIndex, voiceId, modelConfig, textHash)
    return await db.audioChunks.get(id)
  },

  /**
   * Get audio chunk by text hash only (global deduplication lookup).
   * This finds cached audio for the same text regardless of book/position.
   * Useful when:
   * - User re-imports a book (positions may change)
   * - Same text appears in multiple places
   * - Buffered audio should persist across sessions
   */
  async getByTextHash(
    textHash: string,
    voiceId: string,
    modelConfig: string
  ): Promise<AudioChunk | undefined> {
    // Use the compound index [textHash+voiceId+modelConfig]
    const chunks = await db.audioChunks
      .where('[textHash+voiceId+modelConfig]')
      .equals([textHash, voiceId, modelConfig])
      .limit(1)
      .toArray()
    return chunks[0]
  },

  /**
   * Get audio chunk with fallback to global text cache.
   * First tries position-specific lookup, then falls back to text-hash-only lookup.
   * Pocket also checks its versioned background-buffer key so a ready chunk does
   * not briefly appear to be a cache miss when playback reaches it.
   */
  async getWithFallback(
    bookId: string,
    sectionIndex: number,
    chunkIndex: number,
    voiceId: string,
    modelConfig: string,
    textHash: string
  ): Promise<{ chunk: AudioChunk | undefined; source: 'position' | 'textHash' | 'miss' }> {
    const candidates = modelConfigCandidates(voiceId, modelConfig)

    for (const candidate of candidates) {
      const positionChunk = await this.get(bookId, sectionIndex, chunkIndex, voiceId, candidate, textHash)
      if (positionChunk) {
        return { chunk: positionChunk, source: 'position' }
      }
    }

    for (const candidate of candidates) {
      const textHashChunk = await this.getByTextHash(textHash, voiceId, candidate)
      if (textHashChunk) {
        return { chunk: textHashChunk, source: 'textHash' }
      }
    }

    return { chunk: undefined, source: 'miss' }
  },

  /** Save an audio chunk */
  async save(
    bookId: string,
    sectionIndex: number,
    chunkIndex: number,
    voiceId: string,
    modelConfig: string,
    textHash: string,
    audioBlob: Blob,
    duration: number
  ): Promise<string> {
    const id = audioChunkId(bookId, sectionIndex, chunkIndex, voiceId, modelConfig, textHash)
    const chunk: AudioChunk = {
      id,
      bookId,
      sectionIndex,
      chunkIndex,
      voiceId,
      modelConfig,
      textHash,
      audioBlob,
      duration,
      createdAt: new Date(),
    }
    await db.audioChunks.put(chunk)
    return id
  },

  /** Check if a chunk exists in cache */
  async exists(
    bookId: string,
    sectionIndex: number,
    chunkIndex: number,
    voiceId: string,
    modelConfig: string,
    textHash: string
  ): Promise<boolean> {
    const id = audioChunkId(bookId, sectionIndex, chunkIndex, voiceId, modelConfig, textHash)
    const count = await db.audioChunks.where('id').equals(id).count()
    return count > 0
  },

  /**
   * Check whether a chunk is available either at this exact position or in the
   * global text-hash cache. Uses count-only IndexedDB queries so the audio Blob
   * itself is never materialized into JS memory.
   */
  async existsWithFallback(
    bookId: string,
    sectionIndex: number,
    chunkIndex: number,
    voiceId: string,
    modelConfig: string,
    textHash: string
  ): Promise<boolean> {
    const candidates = modelConfigCandidates(voiceId, modelConfig)

    for (const candidate of candidates) {
      const id = audioChunkId(bookId, sectionIndex, chunkIndex, voiceId, candidate, textHash)
      const positionCount = await db.audioChunks.where('id').equals(id).count()
      if (positionCount > 0) return true
    }

    for (const candidate of candidates) {
      const globalCount = await db.audioChunks
        .where('[textHash+voiceId+modelConfig]')
        .equals([textHash, voiceId, candidate])
        .count()
      if (globalCount > 0) return true
    }

    return false
  },

  /** Get all chunks for a section (for sequential playback) */
  async getForSection(
    bookId: string,
    sectionIndex: number,
    voiceId: string,
    modelConfig: string
  ): Promise<AudioChunk[]> {
    const chunks = await db.audioChunks
      .where('[bookId+sectionIndex+chunkIndex]')
      .between([bookId, sectionIndex, 0], [bookId, sectionIndex, Infinity])
      .toArray()

    // Filter by voice and model config
    return chunks
      .filter((c) => c.voiceId === voiceId && c.modelConfig === modelConfig)
      .sort((a, b) => a.chunkIndex - b.chunkIndex)
  },

  /** Delete all chunks for a book */
  async deleteForBook(bookId: string): Promise<number> {
    return await db.audioChunks.where('bookId').equals(bookId).delete()
  },

  /** Delete chunks older than a date (for cache management) */
  async deleteOlderThan(date: Date): Promise<number> {
    return await db.audioChunks.where('createdAt').below(date).delete()
  },

  /** Get total size of cached audio for a book */
  async getSizeForBook(bookId: string): Promise<number> {
    let total = 0
    // Cursor iteration avoids holding every cached audio Blob for the book in
    // one giant JS array at once (important on memory-constrained iOS Safari).
    await db.audioChunks.where('bookId').equals(bookId).each((chunk) => {
      total += chunk.audioBlob.size
    })
    return total
  },

  /** Get total size of all cached audio */
  async getTotalSize(): Promise<number> {
    let total = 0
    await db.audioChunks.each((chunk) => {
      total += chunk.audioBlob.size
    })
    return total
  },

  /** Get chunk count for a book */
  async countForBook(bookId: string): Promise<number> {
    return await db.audioChunks.where('bookId').equals(bookId).count()
  },
}
