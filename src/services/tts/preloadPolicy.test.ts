import { describe, expect, it } from 'vitest'
import { shouldDeferPocketPreload } from './preloadPolicy'

describe('Pocket preload policy', () => {
  it('defers Pocket until explicit Play on iPhone and desktop-identified iPad', () => {
    expect(shouldDeferPocketPreload('pocket18', { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 })).toBe(true)
    expect(shouldDeferPocketPreload('pocket', { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 })).toBe(true)
    expect(shouldDeferPocketPreload('pocket', { userAgent: 'Mac OS X', platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true)
  })
  it('does not change other engines or desktop Pocket', () => {
    expect(shouldDeferPocketPreload('supertonic', { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 })).toBe(false)
    expect(shouldDeferPocketPreload('pocket', { userAgent: 'Mac OS X', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false)
  })
})
