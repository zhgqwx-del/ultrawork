import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { verifyRpmInstall } from "./verify-release-rpm"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(options: { owned?: boolean; probeError?: boolean; leavesExecutable?: boolean } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "uw-rpm-verify-"))
  directories.push(directory)
  const executable = path.join(directory, "mywork")
  const artifact = path.join(directory, "MyWork-0.3.15-1.x86_64.rpm")
  const calls: string[] = []
  const run = (command: string, args: string[]): string => {
    calls.push([command, ...args].join(" "))
    if (command === "rpm" && args[0] === "-qp") return "mywork\nx86_64"
    if (command === "rpm" && args[0] === "-ql") return options.owned === false ? "/usr/bin/other" : executable
    if (command === "sudo" && args.includes("install")) writeFileSync(executable, "installed")
    if (command === "sudo" && args.includes("remove") && !options.leavesExecutable) rmSync(executable, { force: true })
    return ""
  }
  const probe = async (file: string, variant: string) => {
    calls.push(`probe ${variant} ${file}`)
    if (options.probeError) throw new Error("scheduled service did not start")
  }
  return { executable, artifact, calls, run, probe }
}

test("RPM runtime probe runs on the file owned by the installed package, then uninstalls", async () => {
  const { executable, artifact, calls, run, probe } = fixture()
  await verifyRpmInstall(artifact, executable, run, probe)
  expect(calls).toEqual([
    `rpm -qp --queryformat %{NAME}\\n%{ARCH} ${artifact}`,
    `sudo -n dnf install -y ${artifact}`,
    "rpm -ql mywork",
    `probe RPM ${executable}`,
    "sudo -n dnf remove -y mywork",
  ])
})

test("RPM rejects an unrelated executable and removes the package on either ownership or startup failure", async () => {
  const unowned = fixture({ owned: false })
  await expect(verifyRpmInstall(unowned.artifact, unowned.executable, unowned.run, unowned.probe))
    .rejects.toThrow("must own the installed executable")
  expect(unowned.calls.some((call) => call.startsWith("probe"))).toBe(false)
  expect(unowned.calls.at(-1)).toBe("sudo -n dnf remove -y mywork")

  const failed = fixture({ probeError: true })
  await expect(verifyRpmInstall(failed.artifact, failed.executable, failed.run, failed.probe))
    .rejects.toThrow("scheduled service did not start")
  expect(failed.calls.at(-1)).toBe("sudo -n dnf remove -y mywork")
})

test("RPM rejects a pre-existing executable and a residual executable after removal", async () => {
  const existing = fixture()
  writeFileSync(existing.executable, "foreign")
  await expect(verifyRpmInstall(existing.artifact, existing.executable, existing.run, existing.probe))
    .rejects.toThrow("Installer executable already present")
  expect(existing.calls).toEqual([])

  const residual = fixture({ leavesExecutable: true })
  await expect(verifyRpmInstall(residual.artifact, residual.executable, residual.run, residual.probe))
    .rejects.toThrow("Uninstall left the installed executable")
})
