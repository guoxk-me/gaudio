import type { AudioSource, AudioStreamHandle } from './audio-source'

interface OpenAudioSource {
  opening: Promise<AudioStreamHandle>
  users: number
  isOpenSettled: boolean
}

const openSources = new WeakMap<AudioSource, OpenAudioSource>()
const closingSources = new WeakMap<AudioSource, Promise<void>>()

// AI modified: source.close() releases a shared resource, so only its last playback session may call it.
export function acquireAudioSource(source: AudioSource): { opening: Promise<AudioStreamHandle>, release: () => void } {
  let shared = openSources.get(source)
  if (!shared) {
    const closing = closingSources.get(source)
    let opening: Promise<AudioStreamHandle>
    try {
      opening = closing ? closing.then(() => source.open()) : source.open()
    }
    catch (cause) {
      opening = Promise.reject(cause)
    }
    const entry: OpenAudioSource = { opening, users: 0, isOpenSettled: false }
    openSources.set(source, entry)
    const settled = (): void => {
      entry.isOpenSettled = true
      if (entry.users === 0) {
        closeAudioSource(source)
      }
    }
    void opening.then(settled, () => {
      // AI modified: a rejected open produced no usable lease. Retire it before notifying consumers.
      closeAudioSource(source)
    })
    shared = entry
  }

  const entry = shared
  entry.users += 1
  let isReleased = false
  return {
    opening: entry.opening,
    release() {
      if (isReleased) {
        return
      }
      isReleased = true
      entry.users -= 1
      if (entry.users === 0 && entry.isOpenSettled && openSources.get(source) === entry) {
        closeAudioSource(source)
      }
    },
  }
}

function closeAudioSource(source: AudioSource): void {
  openSources.delete(source)
  let closing: Promise<void>
  try {
    // Unload is synchronous. A cleanup error must not become the next session's open error.
    closing = source.close().catch(() => {})
  }
  catch {
    // A failed cleanup must not strand the next session waiting for this source.
    return
  }
  closingSources.set(source, closing)
  const finished = (): void => {
    if (closingSources.get(source) === closing) {
      closingSources.delete(source)
    }
  }
  void closing.then(finished)
}
