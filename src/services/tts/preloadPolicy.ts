import type { TTSEngine } from './types'

/** iOS can terminate the page if Pocket's model loads while other UI work is running. */
export function shouldDeferPocketPreload(engine: TTSEngine, device: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  return (engine === 'pocket' || engine === 'pocket18') && !!device && (
    /iPad|iPhone|iPod/.test(device.userAgent || '') ||
    (device.platform === 'MacIntel' && device.maxTouchPoints > 1)
  )
}
