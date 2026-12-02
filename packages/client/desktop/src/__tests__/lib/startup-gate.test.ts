import { describe, expect, it, vi } from "vitest"
import { DEFAULT_BRAND, resolveIdentity } from "@agent/brand"
import { openStartupGate, type StartupGateDependencies } from "@/lib/startup-gate"
import { ConfigStorage, DEFAULT_CONFIG } from "@/lib/config"
import { hydrateOpenCodeProfile } from "@/lib/opencode-profile"

function setup(status: unknown): StartupGateDependencies {
  return {
    native: true,
    status: vi.fn().mockResolvedValue(status),
    ports: vi.fn().mockResolvedValue({}),
    credentials: vi.fn().mockResolvedValue({}),
  }
}

describe("native startup ownership gate", () => {
  it("does not load or create credentials/ports when the host blocks startup", async () => {
    const deps = setup({ state: "blocked", brand: DEFAULT_BRAND, reason: "Another owner is running" })
    expect((await openStartupGate(deps)).state).toBe("blocked")
    expect(deps.ports).not.toHaveBeenCalled()
    expect(deps.credentials).not.toHaveBeenCalled()
  })

  it.each([null, {}, { state: "ready" }, { state: "ready", brand: resolveIdentity({ brandId: "otherwork", productName: "OtherWork" }) }])("blocks malformed or cross-brand responses: %j", async (status) => {
    const deps = setup(status)
    expect((await openStartupGate(deps)).state).toBe("blocked")
    expect(deps.ports).not.toHaveBeenCalled()
    expect(deps.credentials).not.toHaveBeenCalled()
  })

  it("only loads native credentials after ownership is confirmed, using strict loaders", async () => {
    const deps = setup({ state: "ready", brand: DEFAULT_BRAND })
    expect((await openStartupGate(deps)).state).toBe("ready")
    expect(deps.ports).toHaveBeenCalledWith(true)
    expect(deps.credentials).toHaveBeenCalledWith(true)
  })

  it("blocks a failed native credential lookup instead of using browser defaults", async () => {
    const deps = setup({ state: "ready", brand: DEFAULT_BRAND })
    deps.credentials = vi.fn().mockRejectedValue(new Error("Credential ownership lost"))
    expect((await openStartupGate(deps)).state).toBe("blocked")
  })

  it("opens OpenCode connection settings for an invalid legacy address after native startup", async () => {
    const legacy = { ...DEFAULT_CONFIG, apiBaseUrl: "localhost:7777", apiUsername: "legacy", apiPassword: "legacy-secret" }
    ConfigStorage.save(legacy)
    const deps = setup({ state: "ready", brand: DEFAULT_BRAND })
    const call = vi.fn().mockResolvedValue(null)
    deps.openCodeProfile = () => hydrateOpenCodeProfile(call)

    expect(await openStartupGate(deps)).toEqual({
      state: "ready", brand: DEFAULT_BRAND,
      openCodeRecovery: { reason: "invalid_legacy_address", connection: { apiBaseUrl: "localhost:7777", apiUsername: "legacy", apiPassword: "" } },
    })
    expect(call.mock.calls).toEqual([["get_opencode_profile"]])
    expect(ConfigStorage.load()).toEqual(legacy)
    ConfigStorage.reset()
  })

  it("opens a clean recovery form when the native profile cannot be read", async () => {
    const deps = setup({ state: "ready", brand: DEFAULT_BRAND })
    const call = vi.fn().mockRejectedValue("The OpenCode profile is invalid.")
    deps.openCodeProfile = () => hydrateOpenCodeProfile(call)

    expect(await openStartupGate(deps)).toEqual({
      state: "ready", brand: DEFAULT_BRAND,
      openCodeRecovery: { reason: "profile_unavailable", connection: { apiBaseUrl: "", apiUsername: "", apiPassword: "" } },
    })
    expect(call.mock.calls).toEqual([["get_opencode_profile"]])
  })

  it("allows an explicit browser-only context without querying a native host", async () => {
    const deps = setup(null)
    deps.native = false
    expect((await openStartupGate(deps)).state).toBe("ready")
    expect(deps.status).not.toHaveBeenCalled()
    expect(deps.ports).toHaveBeenCalledWith(false)
  })
})
