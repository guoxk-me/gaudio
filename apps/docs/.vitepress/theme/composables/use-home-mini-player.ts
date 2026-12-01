import { AudioPlayer } from 'gaudio'
import { computed, onMounted, onUnmounted, shallowRef } from 'vue'
import {
  defaultDemoSampleUrl,
  defaultDemoTrackId,
  demoCoverArtUrl,
  demoCoverThumbUrl,
  findDemoTrack,
} from '../../../examples/demo-samples'

export function useHomeMiniPlayer() {
  const defaultTrack = findDemoTrack(defaultDemoTrackId)
  const player = new AudioPlayer({
    source: defaultDemoSampleUrl,
    preload: 'metadata',
    mediaSession: true,
    analyzer: { fftSize: 1024 },
  })

  const isBusy = shallowRef(false)
  const isPaused = shallowRef(true)
  const playerState = shallowRef(player.getState())
  const isLoading = computed(() => playerState.value === 'idle' || playerState.value === 'loading')
  let isDisposed = false

  const coverThumbUrl = computed(() => demoCoverThumbUrl(defaultTrack.coverThumb))

  function syncPlaybackFlags(): void {
    isPaused.value = player.isPaused()
    playerState.value = player.getState()
  }

  async function controlPlayback(): Promise<void> {
    if (isBusy.value || isDisposed) {
      return
    }

    isBusy.value = true

    try {
      // AI modified: use the same load path on mount and when the listener retries a failed sample.
      if (playerState.value === 'idle' || playerState.value === 'error') {
        await player.load()
      }
      else if (player.isPaused()) {
        await player.play()
      }
      else {
        player.pause()
      }
    }
    catch {
      // The player publishes the failure through statechange. Disposal can also abort a pending operation.
    }
    finally {
      if (!isDisposed) {
        syncPlaybackFlags()
        isBusy.value = false
      }
    }
  }

  onMounted(async () => {
    player.setMediaSessionMetadata({
      title: defaultTrack.title,
      artist: defaultTrack.artist,
      album: 'GAudio demo',
      artwork: [
        {
          src: demoCoverArtUrl(defaultTrack.coverFile),
          sizes: '512x512',
          type: 'image/png',
        },
      ],
    })

    player.on('statechange', syncPlaybackFlags)
    player.on('pause', syncPlaybackFlags)
    player.on('play', syncPlaybackFlags)

    await controlPlayback()
  })

  onUnmounted(() => {
    isDisposed = true
    player.dispose()
  })

  return {
    defaultTrack,
    coverThumbUrl,
    isLoading,
    isBusy,
    isPaused,
    playerState,
    controlPlayback,
  }
}

export type HomeMiniPlayerState = ReturnType<typeof useHomeMiniPlayer>
