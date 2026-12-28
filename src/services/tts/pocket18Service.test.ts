import { describe, expect, it, vi, beforeEach } from 'vitest'
const mocks = vi.hoisted(() => ({ reference: vi.fn() }))
vi.mock('./pocketService', () => ({ pocketService: { getLeoReference: mocks.reference } }))
vi.mock('@/services/logging', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }))
import { preparePocket18Reference, getPocket18VoiceId, pocket18ReferenceHash } from './pocket18Service'

describe('Pocket 18M reference handling', () => {
  beforeEach(() => vi.resetAllMocks())
  it('limits a long recording to the tested 12-second encoder window', () => {
    const long = new Float32Array(24000 * 30)
    long.fill(.2, 24000 * 10, 24000 * 22)
    const result = preparePocket18Reference([long], 24000)
    expect(result.length).toBe(24000 * 12)
    expect(result[0]).toBeCloseTo(.2)
    expect(result.at(-1)).toBe(0)
    expect(result.subarray(result.length - 1920).every(value => value === 0)).toBe(true)
  })
  it('resamples and pads a short reference to complete 80-ms frames', () => {
    const input = new Float32Array(44100 * 2).fill(.1)
    const result = preparePocket18Reference([input], 44100)
    expect(result.length % 1920).toBe(0)
    expect(result.length).toBe(49920)
    expect(result.subarray(result.length - 1920).every(value => value === 0)).toBe(true)
    expect(result[1]).toBeCloseTo(.1)
  })
  it('trims excessive trailing silence and preserves a short pause in frame-aligned audio', () => {
    const input = new Float32Array(24000 * 5)
    input.fill(.2, 0, 24000 * 3)
    const result = preparePocket18Reference([input], 24000)
    expect(result.length).toBeLessThan(24000 * 4)
    expect(result.length % 1920).toBe(0)
    expect(result.subarray(result.length - 1920).every(value => value === 0)).toBe(true)
  })
  it('rejects references shorter than a second', () => {
    expect(() => preparePocket18Reference([new Float32Array(100)], 24000)).toThrow('one second')
  })
  it('uses a distinct cache identity and changes it when the local reference changes', async () => {
    const a = new Blob(['reference A']), b = new Blob(['reference B'])
    mocks.reference.mockResolvedValueOnce(a).mockResolvedValueOnce(b)
    const idA = await getPocket18VoiceId(), idB = await getPocket18VoiceId()
    expect(idA).toBe('pocket18-oct26:leo:' + await pocket18ReferenceHash(a))
    expect(idA).not.toBe(idB)
    expect(idA).not.toBe('pocket:leo')
  })
  it('identifies an unconfigured reference instead of reusing old cached audio', async () => {
    mocks.reference.mockRejectedValue(Error('Not installed'))
    expect(await getPocket18VoiceId()).toBe('pocket18-oct26:leo:unconfigured')
  })
})
