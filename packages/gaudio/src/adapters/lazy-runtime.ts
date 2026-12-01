// AI modified: the host owns module URLs, signatures and integrity metadata. Retry the supplied loader verbatim.
export function lazyRuntime<Runtime>(load: (attempt: number) => Promise<Runtime>): () => Promise<Runtime> {
  let pending: Promise<Runtime> | undefined
  let attempt = 0
  return () => {
    pending ??= Promise.resolve().then(() => load(attempt++)).catch((cause: unknown) => {
      pending = undefined
      throw cause
    })
    return pending
  }
}
