import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { opencodeBaseUrl, runtimeBrandContext, type BrandEnv, type RuntimeBrandContext } from "@agent/brand/node"

export type OpenCodeBackendIdentity =
  | { kind: "managed"; brandId: string }
  | { kind: "custom"; brandId: string; baseUrl: string; username: string }

export interface ResolvedOpenCodeProfile {
  /** Safe to persist in a run record. A managed endpoint follows the brand's current port. */
  identity: OpenCodeBackendIdentity
  /** Forward only to the selected OpenCode client. Keep credentials in memory. */
  connection: { baseUrl: string; username: string; password: string }
  configRoot: string
}

export class OpenCodeProfileError extends Error {
  constructor(readonly code: "profile_missing" | "profile_invalid" | "profile_changed", message: string) {
    super(message)
    this.name = "OpenCodeProfileError"
  }
}

function invalidProfile(): OpenCodeProfileError {
  return new OpenCodeProfileError("profile_invalid", "The host OpenCode profile is invalid")
}

function profileObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidProfile()
  return value as Record<string, unknown>
}

function normalizedBaseUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !/^https?:\/\/[^/@\s]+(?:\/|$)/i.test(raw.trim()) || /[?#\u0000-\u001f\u007f]/.test(raw)) {
    throw invalidProfile()
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw invalidProfile()
  }
  if (parsed.username || parsed.password || !parsed.hostname) throw invalidProfile()
  return parsed
}

function basicCredential(raw: unknown, username = false): string {
  // Match the native format and the ApiClient's existing btoa Basic encoding.
  if (typeof raw !== "string" || /[\u0000-\u001f\u007f-\u009f\u0100-\uffff]/.test(raw) ||
      (username && raw.includes(":"))) throw invalidProfile()
  return raw
}

function readProfile(configRoot: string): Record<string, unknown> {
  const path = join(configRoot, "opencode-profile.json")
  let json: unknown
  try {
    if (!lstatSync(path).isFile()) throw invalidProfile()
    json = JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new OpenCodeProfileError("profile_missing", "The host OpenCode profile is not initialized")
    }
    throw invalidProfile()
  }
  const envelope = profileObject(json)
  if (Object.keys(envelope).length !== 2 || envelope.schemaVersion !== 1) throw invalidProfile()
  return profileObject(envelope.profile)
}

function isStoredManagedPassword(configRoot: string, password: string): boolean {
  try {
    const stored = profileObject(JSON.parse(readFileSync(join(configRoot, "sidecar-auth.json"), "utf8")))
    if (typeof stored.password !== "string") throw invalidProfile()
    return stored.password === password
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
    throw invalidProfile()
  }
}

function requireBrandContext(env: BrandEnv): RuntimeBrandContext {
  const context = runtimeBrandContext(env)
  if (!context) {
    throw new OpenCodeProfileError("profile_missing", "The OpenCode profile requires a managed host")
  }
  return context
}

function managedOpenCodeProfile(context: RuntimeBrandContext, env: BrandEnv): ResolvedOpenCodeProfile {
  const { configRoot, identity: { brandId } } = context
  const password = env.OPENCODE_SERVER_PASSWORD || env.ULTRAWORK_SIDECAR_PASSWORD
  if (!password) throw invalidProfile()
  let base: URL
  try {
    base = normalizedBaseUrl(opencodeBaseUrl("", env))
  } catch {
    throw invalidProfile()
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) || base.pathname !== "/") {
    throw invalidProfile()
  }
  return {
    identity: { kind: "managed", brandId },
    connection: {
      baseUrl: base.origin,
      username: basicCredential(env.OPENCODE_SERVER_USERNAME || env.ULTRAWORK_SIDECAR_USERNAME || "opencode", true),
      password: basicCredential(password),
    },
    configRoot,
  }
}

export function resolveOpenCodeProfile(env: BrandEnv = process.env): ResolvedOpenCodeProfile {
  const context = requireBrandContext(env)
  const { configRoot, identity: { brandId } } = context
  const profile = readProfile(configRoot)
  if (profile.kind === "managed") {
    if (Object.keys(profile).length !== 1) throw invalidProfile()
    return managedOpenCodeProfile(context, env)
  }

  if (profile.kind !== "custom" || Object.keys(profile).length !== 4) throw invalidProfile()
  const baseUrl = normalizedBaseUrl(profile.baseUrl).href.replace(/\/+$/, "")
  const username = basicCredential(profile.username, true) || "opencode"
  const password = basicCredential(profile.password)
  const managedPassword = env.OPENCODE_SERVER_PASSWORD || env.ULTRAWORK_SIDECAR_PASSWORD
  if (password && (password === managedPassword || isStoredManagedPassword(configRoot, password))) throw invalidProfile()
  return {
    identity: { kind: "custom", brandId, baseUrl, username },
    connection: { baseUrl, username, password },
    configRoot,
  }
}

export function sameOpenCodeIdentity(expected: OpenCodeBackendIdentity, current: OpenCodeBackendIdentity): boolean {
  return expected.brandId === current.brandId &&
    (expected.kind === "managed"
      ? current.kind === "managed"
      : current.kind === "custom" && expected.baseUrl === current.baseUrl && expected.username === current.username)
}

function assertOriginalProfile(profile: ResolvedOpenCodeProfile, identity: OpenCodeBackendIdentity): ResolvedOpenCodeProfile {
  if (!sameOpenCodeIdentity(identity, profile.identity)) {
    throw new OpenCodeProfileError("profile_changed", "The configured OpenCode profile has changed")
  }
  return profile
}

/** Starting a new task requires its pinned profile to be selected in Settings. */
export function resolveOpenCodeProfileForTask(
  identity: OpenCodeBackendIdentity,
  env: BrandEnv = process.env,
): ResolvedOpenCodeProfile {
  return assertOriginalProfile(resolveOpenCodeProfile(env), identity)
}

/** Recheck a submitted run against its original service, including the host-owned local engine. */
export function resolveOpenCodeProfileForRun(
  identity: OpenCodeBackendIdentity,
  env: BrandEnv = process.env,
): ResolvedOpenCodeProfile {
  return identity.kind === "managed"
    ? assertOriginalProfile(managedOpenCodeProfile(requireBrandContext(env), env), identity)
    : resolveOpenCodeProfileForTask(identity, env)
}
