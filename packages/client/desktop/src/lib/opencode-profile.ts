import { invoke } from "@tauri-apps/api/core"
import { AUTO_API_BASE_URL, ConfigStorage, type AppConfig } from "./config"
import { currentSidecarCredentials } from "./sidecar-auth"

export type OpenCodeConnection = Pick<AppConfig, "apiBaseUrl" | "apiUsername" | "apiPassword">
type OpenCodeProfile =
  | { kind: "managed" }
  | { kind: "custom"; baseUrl: string; username: string; password: string }
type ProfileIpc = (command: string, input?: { profile: OpenCodeProfile }) => Promise<unknown>

export interface DesktopOpenCodeProfile {
  connection: OpenCodeConnection
  needsCredentials: boolean
}

export interface OpenCodeRecovery {
  reason: "invalid_legacy_address" | "profile_unavailable"
  connection: OpenCodeConnection
}

export class OpenCodeRecoveryRequired extends Error {
  constructor(readonly recovery: OpenCodeRecovery) {
    super("The OpenCode connection needs attention.")
  }
}

function recoveryRequired(reason: OpenCodeRecovery["reason"], legacy?: OpenCodeConnection): OpenCodeRecoveryRequired {
  const address = typeof legacy?.apiBaseUrl === "string" ? legacy.apiBaseUrl.trim() : ""
  // An old URL may contain credentials. Only prefill a safe, editable hint.
  const safeAddress = address !== AUTO_API_BASE_URL && !/[@?#\u0000-\u001f\u007f]/.test(address)
  return new OpenCodeRecoveryRequired({
    reason,
    connection: {
      apiBaseUrl: safeAddress ? address : "",
      apiUsername: typeof legacy?.apiUsername === "string" ? legacy.apiUsername : "",
      apiPassword: "",
    },
  })
}

export function normalizeCustomOpenCodeUrl(baseUrl: string): string {
  const candidate = baseUrl.trim()
  try {
    const url = new URL(candidate)
    const authority = /^https?:\/\/([^/?#]+)/i.exec(candidate)?.[1]
    if (authority && !authority.includes("@") && !url.username && !url.password && !/[?#\u0000-\u001f\u007f]/.test(candidate)) {
      return url.href.replace(/\/+$/, "")
    }
  } catch {
    // Keep parser errors from echoing a malformed address with embedded credentials.
  }
  throw new Error("Enter an HTTP or HTTPS OpenCode address without credentials, a query, or a fragment")
}

function toProfile(connection: OpenCodeConnection): OpenCodeProfile {
  if (connection.apiBaseUrl === AUTO_API_BASE_URL) return { kind: "managed" }
  return {
    kind: "custom", baseUrl: normalizeCustomOpenCodeUrl(connection.apiBaseUrl),
    username: connection.apiUsername ?? "", password: connection.apiPassword,
  }
}

function toConnection(value: unknown): OpenCodeConnection {
  if (value && typeof value === "object" && "kind" in value) {
    if (value.kind === "managed") {
      const installed = currentSidecarCredentials()
      if (!installed) throw new Error("The managed OpenCode credentials are unavailable")
      return { apiBaseUrl: AUTO_API_BASE_URL, apiUsername: installed.username, apiPassword: installed.password }
    }
    if (value.kind === "custom" && "baseUrl" in value && "username" in value && "password" in value &&
      typeof value.baseUrl === "string" && typeof value.username === "string" && typeof value.password === "string") {
      if (value.password && value.password === currentSidecarCredentials()?.password) {
        throw new Error("Enter the credentials for the custom OpenCode service")
      }
      return { apiBaseUrl: normalizeCustomOpenCodeUrl(value.baseUrl), apiUsername: value.username, apiPassword: value.password }
    }
  }
  throw new Error("Invalid OpenCode connection profile from the desktop host")
}

/** Run after native brand ownership and credentials have been established. */
export async function hydrateOpenCodeProfile(call: ProfileIpc = invoke): Promise<DesktopOpenCodeProfile> {
  const legacy = ConfigStorage.load()
  let value: unknown
  try {
    value = await call("get_opencode_profile")
  } catch {
    throw recoveryRequired("profile_unavailable")
  }
  if (value === null) {
    let profile: OpenCodeProfile
    try {
      profile = toProfile(legacy)
    } catch {
      throw recoveryRequired("invalid_legacy_address", legacy)
    }
    try {
      value = await call("import_opencode_profile", { profile })
    } catch (error) {
      if (profile.kind !== "custom" || !String(error).includes("OPENCODE_PROFILE_REENTER_CREDENTIALS:")) {
        throw recoveryRequired("profile_unavailable", legacy)
      }
      return {
        connection: { apiBaseUrl: profile.baseUrl, apiUsername: profile.username, apiPassword: "" },
        needsCredentials: true,
      }
    }
  }
  let connection: OpenCodeConnection
  try {
    connection = toConnection(value)
  } catch {
    throw recoveryRequired("profile_unavailable")
  }
  ConfigStorage.save(legacy, false)
  return { connection, needsCredentials: false }
}

/** Prepare a health request without saving or reusing the managed secret for a custom URL. */
export function connectionForOpenCodeTest(connection: OpenCodeConnection): OpenCodeConnection {
  return toConnection(toProfile(connection))
}

export async function saveDesktopOpenCodeProfile(
  connection: OpenCodeConnection,
  call: ProfileIpc = invoke,
): Promise<OpenCodeConnection> {
  const profile = toProfile(connection)
  return toConnection(await call("save_opencode_profile", { profile }))
}
