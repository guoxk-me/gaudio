import type { AudioProtocol, AudioSource } from './audio-source'
import { GAudioError } from '../errors/errors'

// RFC 8216 accepts both registered playlist types; existing streams also use the x- alias.
export const hlsMimeTypes: ReadonlySet<string> = new Set([
  'application/vnd.apple.mpegurl',
  'audio/mpegurl',
  'application/x-mpegurl',
])

export function audioProtocolForMimeType(mimeType: string | undefined): AudioProtocol | undefined {
  // AI modified: codec and charset parameters do not change the manifest type.
  const mimeTypeKey = mimeType?.split(';', 1)[0].trim().toLowerCase()

  if (mimeTypeKey && hlsMimeTypes.has(mimeTypeKey)) {
    return 'hls'
  }
  if (mimeTypeKey === 'application/dash+xml') {
    return 'dash'
  }

  return undefined
}

export function resolveAudioProtocol(source: AudioSource): AudioProtocol {
  if (source.protocol) {
    return source.protocol
  }

  const protocol = audioProtocolForMimeType(source.mimeType)
  if (protocol) {
    return protocol
  }

  if (!source.url) {
    return 'media'
  }

  // AI modified: local URL inspection avoids an extra manifest request during engine selection.
  let pathname: string
  try {
    pathname = new URL(source.url, 'https://gaudio.invalid').pathname.toLowerCase()
  }
  catch (cause) {
    throw new GAudioError('SOURCE_UNAVAILABLE', 'Audio source URL is invalid', cause)
  }
  if (pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')) {
    return 'hls'
  }
  if (pathname.endsWith('.mpd')) {
    return 'dash'
  }
  return 'media'
}
