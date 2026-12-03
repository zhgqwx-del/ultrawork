import { afterEach, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { approveScheduledText, readScheduledText, SCHEDULED_TEXT_FILE_LIMIT } from "../scheduling/text-input.js"

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "uw-scheduled-text-"))
  temporary.push(root)
  return root
}

test("AC-SCHED-010/017: an approved text file is read fresh without including nearby data", async () => {
  const root = workspace()
  const daily = join(root, "work-log.md")
  writeFileSync(daily, "first")
  writeFileSync(join(root, "another.txt"), "unselected")
  writeFileSync(join(root, ".env"), "synthetic secret")
  const approval = await approveScheduledText(root, [daily])

  expect(await readScheduledText(approval)).toEqual([{ name: "work-log.md", text: "first" }])
  appendFileSync(daily, "\nsecond")
  expect(await readScheduledText(approval)).toEqual([{ name: "work-log.md", text: "first\nsecond" }])
})

test("AC-SCHED-010: out-of-root, hidden, non-text, directory and link inputs are rejected at approval", async () => {
  const root = workspace()
  const outside = workspace()
  const other = join(outside, "outside.txt")
  writeFileSync(other, "outside")
  writeFileSync(join(root, ".env"), "synthetic secret")
  writeFileSync(join(root, "..note.txt"), "hidden")
  writeFileSync(join(root, "report.xlsx"), "not text format")
  writeFileSync(join(root, "inside.txt"), "allowed")

  // A directory junction is available on Windows without symlink privileges.
  const link = join(root, "source")
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir")
  mkdirSync(join(root, "folder.txt"))
  for (const path of [other, join(root, ".env"), join(root, "..note.txt"), join(root, "report.xlsx"),
    join(root, "folder.txt"), join(link, "outside.txt")]) {
    await expect(approveScheduledText(root, [path])).rejects.toThrow()
  }
  const unicode = join(root, "汇总.TXT")
  writeFileSync(unicode, "内容")
  expect(await readScheduledText(await approveScheduledText(root, [unicode]))).toEqual([{ name: "汇总.TXT", text: "内容" }])
})

test("AC-SCHED-009/010: a saved approval cannot follow replacement of the file or its parent", async () => {
  const root = workspace()
  const folder = join(root, "sources")
  mkdirSync(folder)
  const selected = join(folder, "week.csv")
  writeFileSync(selected, "approved")
  const approval = await approveScheduledText(root, [selected])
  // Keep the original on disk to avoid filesystem reuse of its identity.
  renameSync(selected, join(folder, "original.csv"))
  writeFileSync(selected, "replacement")
  await expect(readScheduledText(approval)).rejects.toThrow(/changed/i)

  const current = await approveScheduledText(root, [selected])
  const outside = workspace()
  writeFileSync(join(outside, "week.csv"), "outside")
  renameSync(folder, join(root, "old-sources"))
  symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir")
  await expect(readScheduledText(current)).rejects.toThrow()
})

test("AC-SCHED-010: oversize and invalid UTF-8 inputs fail without returning partial input", async () => {
  const root = workspace()
  const data = join(root, "notes.txt")
  writeFileSync(data, "small")
  const approval = await approveScheduledText(root, [data])
  writeFileSync(data, Buffer.alloc(SCHEDULED_TEXT_FILE_LIMIT + 1, 65))
  await expect(readScheduledText(approval)).rejects.toThrow(/limit/i)
  writeFileSync(data, Buffer.from([0xc3, 0x28]))
  await expect(readScheduledText(approval)).rejects.toThrow(/text/i)
})

test("AC-SCHED-010: per-file allowance does not bypass the combined byte limit", async () => {
  const root = workspace()
  const files = ["one.txt", "two.txt", "three.txt", "four.txt"].map((name) => join(root, name))
  for (const file of files) writeFileSync(file, Buffer.alloc(SCHEDULED_TEXT_FILE_LIMIT, 65))
  await expect(readScheduledText(await approveScheduledText(root, files.slice(0, 3)))).resolves.toHaveLength(3)
  await expect(readScheduledText(await approveScheduledText(root, files))).rejects.toThrow(/limit/i)
})
