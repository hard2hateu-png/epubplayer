import { describe, expect, it } from 'vitest'
import { splitTextIntoChunks } from './textChunking'

describe('splitTextIntoChunks', () => {
  it('preserves the existing sentence-first behavior by default', () => {
    const longSentence = `${'word '.repeat(45).trim()}.`
    const chunks = splitTextIntoChunks(longSentence, 150)
    expect(chunks).toEqual([longSentence])
  })

  it('bounds oversized sentences when requested', () => {
    const longSentence = `She looked over at him, ${'wondering what he meant '.repeat(12)}before answering.`
    const chunks = splitTextIntoChunks(longSentence, 150, { splitLongSentences: true })

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((chunk) => chunk.length <= 150)).toBe(true)
    expect(chunks.join(' ').replace(/\s+/g, ' ').trim()).toBe(
      longSentence.replace(/\s+/g, ' ').trim(),
    )
  })

  it('keeps normal sentences together up to the configured limit', () => {
    const text = 'One short sentence. Another short sentence. A third one.'
    const chunks = splitTextIntoChunks(text, 100, { splitLongSentences: true })
    expect(chunks).toEqual([text])
  })

  it('does not append the start of an oversized sentence to the previous page', () => {
    const intro = 'He watched her from across the room.'
    const longSentence = `She leaned closer, studying his expression, because ${'she had wanted to ask him this for years, '.repeat(4)}but had never found the nerve.`
    const chunks = splitTextIntoChunks(`${intro} ${longSentence}`, 150, {
      splitLongSentences: true,
    })

    expect(chunks[0]).toBe(intro)
    expect(chunks.every((chunk) => chunk.length <= 150)).toBe(true)
  })

  it('keeps a quoted question with its dialogue tag when a better pause exists', () => {
    const text = '"I had wanted to ask you this for months, but every time I tried, I lost my nerve, and now I just need to know whether it is true that you dated a newsreader?" she asked, delighted at her own daring.'
    const chunks = splitTextIntoChunks(text, 150, { splitLongSentences: true })

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every((chunk) => chunk.length <= 150)).toBe(true)
    expect(chunks.some((chunk) => /newsreader\?["”’]?\s*$/.test(chunk))).toBe(false)
    expect(chunks.some((chunk) => /^she asked\b/i.test(chunk))).toBe(false)
    expect(chunks.join(' ').replace(/\s+/g, ' ').trim()).toBe(text)
  })

  it('avoids a tiny final orphan when an earlier breath boundary is available', () => {
    const text = 'She kept talking about the summer they had planned together, the apartment near the water, the family dinners, the long drives after class, because none of it had ever felt temporary to her.'
    const chunks = splitTextIntoChunks(text, 150, { splitLongSentences: true })
    const lastChunkWords = chunks.at(-1)?.match(/\S+/g)?.length ?? 0

    expect(chunks.every((chunk) => chunk.length <= 150)).toBe(true)
    expect(lastChunkWords).toBeGreaterThan(4)
    expect(chunks.join(' ').replace(/\s+/g, ' ').trim()).toBe(text)
  })
})

describe('Pocket 18M literary chunking', () => {
  it('keeps a complete long sentence and its dialogue tag in a single prompt', async () => {
    const { splitPocket18Text } = await import('./textChunking')
    const passage = '“I was going to say something last night, but then you told me you were leaving in the morning, and I thought perhaps I had misunderstood everything we had been talking about,” she said.'
    expect(passage.length).toBeGreaterThan(150)
    expect(splitPocket18Text(passage)).toEqual([passage])
  })
  it('keeps honorifics and quoted questions together at the boundary', async () => {
    const { splitPocket18Text } = await import('./textChunking')
    const sentence = 'Dr. Smith paused in the doorway. “Are you really going to tell him?” she asked.'
    const chunks = splitPocket18Text(sentence + ' ' + 'Another sentence, long enough to fill the remaining chunk, followed.', 100)
    expect(chunks[0]).toBe(sentence)
    expect(chunks.join(' ')).toBe(sentence + ' Another sentence, long enough to fill the remaining chunk, followed.')
  })
})
