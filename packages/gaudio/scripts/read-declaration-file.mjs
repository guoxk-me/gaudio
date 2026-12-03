import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

// AI modified: inspect and read one open file so a replaced path cannot change the bytes we embed or verify.
export async function readDeclarationFile(filePath) {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) {
      throw new Error(`${filePath} is not a file.`)
    }
    return await file.readFile('utf8')
  }
  finally {
    await file.close()
  }
}
