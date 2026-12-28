/**
 * Speech-only prompt preparation: retain the source text in the reader.
 * Match Pocket's sentence-ending requirements without inserting a second stop
 * after a closing quote or turning a trailing comma into ",.".
 */
const TARGET_TOKENS = 50
const HARD_TOKENS = 64
const CLOSERS = /["'”’\])]+$/
export function preparePrompt(text) {
  const normalized = text.trim()
    .replace(/[—–]/g, ', ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/([.!?…])\s*[,;:]/g, '$1')
    .trim()
  if (!normalized) throw Error('No text to narrate')
  const capitalized = normalized.replace(/^([^\p{L}]*)(\p{L})/u, (_, prefix, letter) => prefix + letter.toUpperCase())
  const core = capitalized.replace(CLOSERS, '').trimEnd()
  if (/[.!?…]$/.test(core)) return capitalized
  const closers = capitalized.slice(core.length)
  if (/[,;:\-]$/.test(core)) return core.replace(/[,;:\-]+$/, '.') + closers
  return capitalized + '.'
}

function boundaryScore(left, right) {
  const end = left.replace(CLOSERS, '').trimEnd()
  if (/[.!?…]$/.test(end)) {
    if (/\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.$/i.test(end)) return -100
    if (CLOSERS.test(left) && /^(?:he|she|they|i|we|[A-Z][\w'-]+)\s+(?:said|asked|replied|answered|whispered|muttered|added|called|cried|laughed|continued|sighed)\b/i.test(right)) return -100
    return 100
  }
  if (/[;:]$/.test(end)) return 85
  if (/,$/.test(end)) return 70
  if (/^(?:but|and|because|although|while|yet)\b/i.test(right)) return 30
  return 0
}

/** Prefer complete thoughts. Only split token-heavy prompts at a natural pause
 * when possible; preserve a modestly longer sentence rather than forcing a
 * mid-sentence reset. Every part is prepared independently, never truncated. */
export function promptParts(text, encodeIds) {
  const result = []
  let remaining = text.trim().replace(/\s+/g, ' ')
  while (remaining) {
    const prepared = preparePrompt(remaining)
    const ids = encodeIds(prepared)
    if (ids.length <= TARGET_TOKENS) {
      result.push({ text: prepared, ids }); break
    }
    let best = null
    for (const match of remaining.matchAll(/\s+/g)) {
      const cut = match.index
      const left = remaining.slice(0, cut), right = remaining.slice(cut).trimStart()
      if (!right) continue
      const prompt = preparePrompt(left), tokens = encodeIds(prompt)
      if (tokens.length > HARD_TOKENS) break
      if (tokens.length < 15) continue
      let score = boundaryScore(left, right)
      if (tokens.length > TARGET_TOKENS) score -= 20
      if (right.split(/\s+/).length < 5) score -= 100
      score -= Math.abs(TARGET_TOKENS - tokens.length) * .45
      if (!best || score > best.score) best = { cut, prompt, tokens, score }
    }
    // A whole moderately long sentence is preferable to a synthetic stop.
    if (ids.length <= HARD_TOKENS && (!best || best.score < 45)) {
      result.push({ text: prepared, ids }); break
    }
    if (!best) {
      // A pathological unbroken token is not a reasonable narration prompt.
      // Fail visibly instead of silently discarding or repeating words.
      throw Error('Pocket 18M could not split this passage safely.')
    }
    result.push({ text: best.prompt, ids: best.tokens })
    remaining = remaining.slice(best.cut).trimStart()
  }
  return result
}
