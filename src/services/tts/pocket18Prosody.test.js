import { describe, expect, it } from 'vitest'
import { preparePrompt, promptParts } from '../../../public/pocket18/prosody.mjs'

describe('Pocket 18M speech prompt prosody', () => {
  it('does not add a false full stop after a dialogue question or exclamation', () => {
    expect(preparePrompt('“Are you sure?”')).toBe('"Are you sure?"')
    expect(preparePrompt('“Wait!”')).toBe('"Wait!"')
    expect(preparePrompt('“I thought…”')).toBe('"I thought…"')
  })
  it('prepares punctuation at a genuine clause break without double stops', () => {
    expect(preparePrompt('she turned,' )).toBe('She turned.')
    expect(preparePrompt('I know—')).toBe('I know.')
  })
  it('preserves a longer complete thought rather than breaking mid-phrase', () => {
    const words = Array.from({length: 55}, () => 'word').join(' ') + '.'
    const encode = s => s.split(/\s+/).map((_, i) => i)
    expect(promptParts(words, encode)).toHaveLength(1)
  })
  it('chooses a meaningful punctuation boundary and retains all words', () => {
    const first = Array.from({length: 43}, () => 'word').join(' ') + '.'
    const second = Array.from({length: 31}, () => 'other').join(' ') + '.'
    const encode = s => s.split(/\s+/).map((_, i) => i)
    expect(promptParts(first + ' ' + second, encode).map(p => p.text)).toEqual([preparePrompt(first), preparePrompt(second)])
  })
})
