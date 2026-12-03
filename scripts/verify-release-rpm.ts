import assert from "node:assert/strict"
import { existsSync } from "node:fs"

/** Exercise the package manager's transaction before launching the packaged host. */
export async function verifyRpmInstall(
  file: string,
  executable: string,
  run: (command: string, args: string[], capture?: boolean) => string,
  probe: (executable: string, variant: string) => Promise<void>,
): Promise<void> {
  assert(!existsSync(executable), `Installer executable already present: ${executable}`)
  const [name, architecture] = run("rpm", ["-qp", "--queryformat", "%{NAME}\\n%{ARCH}", file], true).split("\n")
  assert(/^[A-Za-z0-9][A-Za-z0-9+._-]*$/.test(name), `Invalid RPM name: ${name}`)
  assert.equal(architecture, "x86_64", "Expected an x86_64 release RPM")
  console.log(`Installing RPM ${name}`)
  run("sudo", ["-n", "dnf", "install", "-y", file])
  try {
    const files = run("rpm", ["-ql", name], true)
    assert(files.split("\n").includes(executable), "The RPM must own the installed executable")
    await probe(executable, "RPM")
  } finally {
    console.log(`Removing RPM ${name}`)
    run("sudo", ["-n", "dnf", "remove", "-y", name])
    assert(!existsSync(executable), "Uninstall left the installed executable")
  }
  console.log(`PASS RPM: ${name} removed by DNF`)
}
