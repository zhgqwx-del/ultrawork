import { constants, type BigIntStats } from "node:fs"
import { lstat, open, realpath, type FileHandle } from "node:fs/promises"
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path"

export const SCHEDULED_TEXT_FILE_LIMIT = 64 * 1024
const TOTAL_TEXT_LIMIT = 192 * 1024
const MAX_FILES = 8
const TEXT_EXTENSIONS = new Set([".md", ".txt", ".csv"])
const OPEN_FLAGS = process.platform === "win32"
  ? constants.O_RDONLY
  : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

interface ApprovedFile {
  path: string
  identity: string
}

interface TextApproval {
  root: string
  rootIdentity: string
  files: ApprovedFile[]
}

function identity(stat: BigIntStats): string {
  if (!stat.ino) throw new Error("File system did not provide an identity")
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

async function checkRoot(path: string, expected?: string) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || relative(path, await realpath(path)) !== "") {
    throw new Error("Scheduled workspace changed; select the workspace again")
  }
  const actual = identity(stat)
  if (expected !== undefined && actual !== expected) {
    throw new Error("Scheduled workspace changed; select the workspace again")
  }
  return actual
}

function checkRelativePath(path: string): void {
  if (!path || isAbsolute(path) || path.split(sep).some((part) =>
    !part || part.startsWith(".") || part.includes(":")) || !TEXT_EXTENSIONS.has(extname(path).toLowerCase())) {
    throw new Error("Select a visible Markdown, text, or CSV file inside the workspace")
  }
}

async function approvedHandle(root: string, input: string, expected?: string) {
  checkRelativePath(input)
  const path = join(root, input)
  const selected = await lstat(path, { bigint: true })
  if (!selected.isFile() || selected.nlink !== 1n || relative(path, await realpath(path)) !== "") {
    throw new Error("Selected text file changed or is a link; select it again")
  }
  const selectedIdentity = identity(selected)
  if (expected !== undefined && selectedIdentity !== expected) {
    throw new Error("Selected text file changed; select it again")
  }

  const handle = await open(path, OPEN_FLAGS)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== selectedIdentity ||
        relative(path, await realpath(path)) !== "") {
      throw new Error("Selected text file changed; select it again")
    }
    return { handle, stat, identity: selectedIdentity }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/** The caller supplies the files the user selected explicitly. */
export async function approveScheduledText(workspace: string, paths: readonly string[]): Promise<TextApproval> {
  if (paths.length === 0 || paths.length > MAX_FILES) throw new Error("Select between 1 and 8 text files")
  const root = await realpath(workspace)
  const rootIdentity = await checkRoot(root)
  const selected = new Set<string>()
  const files: ApprovedFile[] = []

  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error("Selected file paths must be absolute")
    const input = relative(resolve(workspace), path)
    const { handle, identity: fileIdentity } = await approvedHandle(root, input)
    try {
      if (selected.has(fileIdentity)) throw new Error("Select each text file only once")
      selected.add(fileIdentity)
      files.push({ path: input, identity: fileIdentity })
    } finally {
      await handle.close()
    }
  }
  await checkRoot(root, rootIdentity)
  return { root, rootIdentity, files }
}

async function boundedRead(handle: FileHandle, before: BigIntStats, limit: number): Promise<Buffer> {
  if (before.size > BigInt(limit)) throw new Error("Scheduled text input exceeds the byte limit")
  const bytes = Buffer.alloc(limit + 1)
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  if (offset > limit) throw new Error("Scheduled text input exceeds the byte limit")
  const after = await handle.stat({ bigint: true })
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("Selected text file changed during the read; run the task again")
  }
  return bytes.subarray(0, offset)
}

/** Return only bounded, freshly read text for the approved file identities. */
export async function readScheduledText(approval: TextApproval): Promise<{ name: string; text: string }[]> {
  await checkRoot(approval.root, approval.rootIdentity)
  const result: { name: string; text: string }[] = []
  let remaining = TOTAL_TEXT_LIMIT
  const decoder = new TextDecoder("utf-8", { fatal: true })
  for (const file of approval.files) {
    const { handle, stat } = await approvedHandle(approval.root, file.path, file.identity)
    try {
      const bytes = await boundedRead(handle, stat, Math.min(SCHEDULED_TEXT_FILE_LIMIT, remaining))
      let text: string
      try {
        text = decoder.decode(bytes)
      } catch {
        throw new Error("Selected source must be UTF-8 text")
      }
      if (text.includes("\0")) throw new Error("Selected source must be UTF-8 text")
      remaining -= bytes.length
      result.push({ name: file.path.split(sep).join("/"), text })
    } finally {
      await handle.close()
    }
  }
  await checkRoot(approval.root, approval.rootIdentity)
  return result
}
