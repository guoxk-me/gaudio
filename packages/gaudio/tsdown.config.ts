import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    // AI modified: native playback can ship without the high-level player and protocol router.
    lite: 'src/lite.ts',
    hls: 'src/adapters/hls/index.ts',
    dash: 'src/adapters/dash/index.ts',
  },
  format: ['esm', 'cjs'],
  // AI modified: declaration maps must be emitted by the declaration pipeline, not only the JavaScript build.
  dts: {
    sourcemap: true,
  },
  clean: true,
  sourcemap: true,
  plugins: [{
    name: 'omit-runtime-sourcemaps',
    generateBundle(_, bundle) {
      // AI modified: declaration maps enable JS maps too. Keep runtime debugging in watch mode only.
      if (this.meta.watchMode)
        return
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !/\.[cm]?js$/.test(chunk.fileName))
          continue
        if (chunk.sourcemapFileName)
          delete bundle[chunk.sourcemapFileName]
        chunk.code = chunk.code.replace(/\n\/\/# sourceMappingURL=[^\n]*\n?$/, '')
        chunk.map = null
        chunk.sourcemapFileName = null
      }
    },
  }],
  // AI modified: validate package metadata and type entry points before npm publish.
  publint: true,
  attw: true,
  // AI modified: preserve the .js ESM output required by the package export contract.
  fixedExtension: false,
})
