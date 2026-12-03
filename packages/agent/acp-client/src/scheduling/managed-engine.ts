import { readFileSync } from "node:fs"
import { runtimeBrandContext } from "@agent/brand/node"

/** The host records the owned listener's PID and creation identity after health. */
export function managedEngineGeneration(baseUrl: string): string | undefined {
  try {
    const context = runtimeBrandContext()
    if (!context) return
    const registry = JSON.parse(readFileSync(context.portsRegistryPath, "utf8"))
    if (registry?.brandId !== context.identity.brandId || registry?.instanceId !== context.instanceId) return
    const engine = registry.opencode
    const identity = engine?.identity
    const endpoint = new URL(baseUrl)
    if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
        Number(endpoint.port) !== engine?.port || engine?.pid !== identity?.pid ||
        !Number.isInteger(identity?.pid) || identity.pid <= 0 || typeof identity.startedAt !== "string" || !identity.startedAt) return
    return `${identity.pid}:${identity.startedAt}`
  } catch {
    return
  }
}

/** A newer listener on its own cannot attest that the former one exited. */
export function managedEngineExited(generation: string): boolean {
  const pid = Number(generation.split(":", 1)[0])
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}
