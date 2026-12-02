import { invoke } from "@tauri-apps/api/core"
import type { BrandIdentity } from "@agent/brand"
import { APP_BRAND } from "./brand"
import { loadSidecarPorts } from "./sidecar-ports"
import { loadSidecarCredentials } from "./sidecar-auth"
import { isNativeDesktop } from "./desktop-runtime"
import { hydrateOpenCodeProfile, OpenCodeRecoveryRequired, type DesktopOpenCodeProfile, type OpenCodeRecovery } from "./opencode-profile"

export { isNativeDesktop } from "./desktop-runtime"

export interface StartupStatus {
  state: "ready" | "blocked"
  brand: BrandIdentity
  reason?: string
  paths?: Record<string, string>
  openCodeProfile?: DesktopOpenCodeProfile
  openCodeRecovery?: OpenCodeRecovery
}

function statusFrom(value: unknown): StartupStatus {
  if (!value || typeof value !== "object") throw new Error("Invalid startup status from the desktop host")
  const status = value as StartupStatus
  if (status.state !== "ready" && status.state !== "blocked") throw new Error("Invalid desktop startup state")
  if (status.brand?.brandId !== APP_BRAND.brandId || status.brand?.identifier !== APP_BRAND.identifier) {
    throw new Error("The desktop host and interface have different brand identities")
  }
  return status
}

export interface StartupGateDependencies {
  native: boolean
  status: () => Promise<unknown>
  ports: (strict?: boolean) => Promise<unknown>
  credentials: (strict?: boolean) => Promise<unknown>
  openCodeProfile?: () => Promise<DesktopOpenCodeProfile>
}

/** No credentials, ports, workspace or business providers are touched on Blocked. */
export async function openStartupGate(deps: StartupGateDependencies = {
  native: isNativeDesktop(),
  status: () => invoke("get_startup_status"),
  ports: loadSidecarPorts,
  credentials: loadSidecarCredentials,
  openCodeProfile: hydrateOpenCodeProfile,
}): Promise<StartupStatus> {
  try {
    if (deps.native) {
      const status = statusFrom(await deps.status())
      if (status.state === "blocked") return status
      await Promise.all([deps.ports(true), deps.credentials(true)])
      if (deps.openCodeProfile) {
        try {
          return { ...status, openCodeProfile: await deps.openCodeProfile() }
        } catch (error) {
          if (error instanceof OpenCodeRecoveryRequired) return { ...status, openCodeRecovery: error.recovery }
          throw error
        }
      }
      return status
    }
    await Promise.all([deps.ports(false), deps.credentials(false)])
    return { state: "ready", brand: APP_BRAND }
  } catch (error) {
    return {
      state: "blocked", brand: APP_BRAND,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
