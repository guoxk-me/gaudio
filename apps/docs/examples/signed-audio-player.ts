import { AudioPlayer } from 'gaudio'
import { createHlsAdapter } from 'gaudio/hls'

interface SignedAudioUrl {
  url: string
  expiresAt: number
}

export function createSignedAudioPlayer(): AudioPlayer {
  return new AudioPlayer({
    // AI modified: the signed URL is resolved by open() after the HLS route is selected.
    adapters: [createHlsAdapter()],
    source: {
      kind: 'url',
      protocol: 'hls',
      mimeType: 'application/vnd.apple.mpegurl',
      async open() {
        const response = await fetch('/api/audio-url', { credentials: 'include' })
        if (!response.ok) {
          throw new Error('Failed to create signed audio URL')
        }

        const signedAudioUrl: SignedAudioUrl = await response.json()
        return { url: signedAudioUrl.url }
      },
      async close() {
        await fetch('/api/audio-url/release', { method: 'POST' }).catch(() => {})
      },
    },
  })
}
