import { readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { readDeclarationFile } from './read-declaration-file.mjs'

const packageRoot = await realpath(resolve(import.meta.dirname, '..'))
const distributionRoot = resolve(packageRoot, 'dist')
const declarationMapFiles = []

async function collectDeclarationMapFiles(directory) {
  const directoryEntries = await readdir(directory, { withFileTypes: true })

  for (const directoryEntry of directoryEntries) {
    const entryPath = resolve(directory, directoryEntry.name)
    if (directoryEntry.isDirectory()) {
      await collectDeclarationMapFiles(entryPath)
    }
    else if (/\.d\.(?:cts|mts|ts)\.map$/.test(directoryEntry.name)) {
      declarationMapFiles.push(entryPath)
    }
  }
}

// AI modified: declaration maps must remain useful after npm omits the package's private source tree.
await collectDeclarationMapFiles(distributionRoot)

for (const declarationMapFile of declarationMapFiles) {
  const declarationMap = JSON.parse(await readFile(declarationMapFile, 'utf8'))
  if (!Array.isArray(declarationMap.sources) || declarationMap.sources.length === 0) {
    throw new Error(`${relative(distributionRoot, declarationMapFile)} has no declaration sources.`)
  }

  const sourceRoot = typeof declarationMap.sourceRoot === 'string'
    ? declarationMap.sourceRoot
    : ''
  const sourceContents = []

  for (const sourceReference of declarationMap.sources) {
    if (typeof sourceReference !== 'string') {
      throw new TypeError(`${relative(distributionRoot, declarationMapFile)} contains a non-string source reference.`)
    }

    const sourcePath = await realpath(resolve(dirname(declarationMapFile), sourceRoot, decodeURIComponent(sourceReference)))
    const packageRelativePath = relative(packageRoot, sourcePath)
    const isInsidePackage = packageRelativePath !== '..'
      && !packageRelativePath.startsWith(`..${sep}`)
      && !isAbsolute(packageRelativePath)

    if (!isInsidePackage) {
      throw new Error(`${relative(distributionRoot, declarationMapFile)} references a source outside the package.`)
    }

    sourceContents.push(await readDeclarationFile(sourcePath))
  }

  declarationMap.sourcesContent = sourceContents
  await writeFile(declarationMapFile, `${JSON.stringify(declarationMap)}\n`)
}
