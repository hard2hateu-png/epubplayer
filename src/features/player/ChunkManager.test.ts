import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ hash: vi.fn(), settings: vi.fn() }))
vi.mock('@/services/storage', () => ({ hashText: mocks.hash }))
vi.mock('@/services/storage/settingsRepository', () => ({ settingsRepository: { getAll: mocks.settings } }))
vi.mock('./playerStore', () => ({ usePlayerStore: { getState: () => ({ chunkDuration: 0 }) } }))
import { ChunkManager } from './ChunkManager'

describe('ChunkManager', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.hash.mockImplementation(async (text: string) => text)
    mocks.settings.mockResolvedValue({ ttsEngine: 'pocket', maxChunkChars: 150 })
  })
  it('shares pending chapter loads and marks loaded only after the chunks exist', async () => {
    const manager = new ChunkManager()
    const first = manager.loadSection(0, 'A short sentence.')
    const second = manager.loadSection(0, 'A short sentence.')
    expect(manager.isSectionLoaded(0)).toBe(false)
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(mocks.hash).toHaveBeenCalledTimes(1)
    expect(manager.getSectionChunkCount(0)).toBe(1)
    expect(manager.getChunk({ sectionIndex: 0, chunkIndex: 0 })?.text).toBe('A short sentence.')
  })
  it('does not repopulate the cleared book with a late chapter load', async () => {
    const manager = new ChunkManager()
    let finish!: (v: string) => void
    mocks.hash.mockReturnValueOnce(new Promise<string>(r => { finish = r }))
    const old = manager.loadSection(0, 'The old book.')
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(mocks.hash).toHaveBeenCalledTimes(1))
    manager.clear()
    await manager.loadSection(0, 'The new book.')
    finish('old')
    await rejected
    expect(manager.getSectionText(0)).toBe('The new book.')
    expect(manager.getSectionChunks(0).map(c => c.text)).toEqual(['The new book.'])
  })
  it('indexes chapters independently and removes only the cleared chapter', async () => {
    const manager = new ChunkManager()
    await manager.loadSection(0, 'First chapter.')
    await manager.loadSection(1, 'Second chapter.')
    manager.clearSection(0)
    expect(manager.getChunk({ sectionIndex: 0, chunkIndex: 0 })).toBeUndefined()
    expect(manager.getChunk({ sectionIndex: 1, chunkIndex: 0 })?.text).toBe('Second chapter.')
  })
})

describe('Pocket 18M cadence layout', () => {
  it('uses a longer complete sentence in the new engine without changing original Pocket', async () => {
    const text = '“I was going to say something last night, but then you told me you were leaving in the morning, and I thought perhaps I had misunderstood everything we had been talking about,” she said.'
    mocks.hash.mockImplementation(async (text: string) => text)
    mocks.settings.mockResolvedValue({ ttsEngine: 'pocket18', maxChunkChars: 300 })
    const manager = new ChunkManager()
    const result = await manager.loadSection(0, text)
    expect(result.map(c => c.text)).toEqual([text])
    manager.clear()
    mocks.settings.mockResolvedValue({ ttsEngine: 'pocket', maxChunkChars: 150 })
    expect((await manager.loadSection(0, text)).length).toBeGreaterThan(1)
  })
})
