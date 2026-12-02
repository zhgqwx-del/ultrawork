import { beforeEach, describe, expect, it, vi } from "vitest"
import { AUTO_API_BASE_URL, ConfigStorage, DEFAULT_CONFIG } from "@/lib/config"
import { connectionForOpenCodeTest, hydrateOpenCodeProfile, saveDesktopOpenCodeProfile } from "@/lib/opencode-profile"
import { __setSidecarCredentialsForTest } from "@/lib/sidecar-auth"

const native = { username: "opencode", password: "installed-local-secret" }

describe("AC-SCHED-009/024: desktop OpenCode backend profile", () => {
  beforeEach(() => {
    localStorage.clear()
    __setSidecarCredentialsForTest(native)
  })

  it("uses an established native profile even if a stale WebView profile is present", async () => {
    ConfigStorage.save({ ...DEFAULT_CONFIG, apiBaseUrl: "https://stale.invalid", apiPassword: "old-secret" })
    const call = vi.fn().mockResolvedValue({ kind: "custom", baseUrl: "https://configured.invalid/team", username: "me", password: "current" })
    expect(await hydrateOpenCodeProfile(call)).toEqual({
      connection: { apiBaseUrl: "https://configured.invalid/team", apiUsername: "me", apiPassword: "current" },
      needsCredentials: false,
    })
    expect(call.mock.calls).toEqual([["get_opencode_profile"]])
    expect(localStorage.getItem("ultrawork-config")).not.toContain("old-secret")
    expect(localStorage.getItem("ultrawork-config")).not.toContain("current")
  })

  it("imports managed mode without migrating stale host credentials and uses the current native ones", async () => {
    ConfigStorage.save({ ...DEFAULT_CONFIG, apiPassword: "test123", apiUsername: "opencode", theme: "dark" })
    const call = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: "managed" })
    expect(await hydrateOpenCodeProfile(call)).toMatchObject({
      connection: { apiBaseUrl: AUTO_API_BASE_URL, apiUsername: native.username, apiPassword: native.password },
    })
    expect(call).toHaveBeenLastCalledWith("import_opencode_profile", { profile: { kind: "managed" } })
    expect(ConfigStorage.load().theme).toBe("dark")
    expect(localStorage.getItem("ultrawork-config")).not.toContain("test123")
  })

  it("keeps embedded legacy credentials out of the recovery form and leaves storage untouched", async () => {
    const baseUrl = "http://legacy-user:embedded-secret@localhost:7777"
    ConfigStorage.save({ ...DEFAULT_CONFIG, apiBaseUrl: baseUrl, apiPassword: "legacy-password" })
    const call = vi.fn().mockResolvedValue(null)
    await expect(hydrateOpenCodeProfile(call)).rejects.toMatchObject({
      recovery: {
        reason: "invalid_legacy_address",
        connection: { apiBaseUrl: "", apiPassword: "" },
      },
    })
    expect(call.mock.calls).toEqual([["get_opencode_profile"]])
    expect(ConfigStorage.load()).toMatchObject({ apiBaseUrl: baseUrl, apiPassword: "legacy-password" })
  })

  it("never passes a possibly inherited native password into an ambiguous custom connection", async () => {
    ConfigStorage.save({ ...DEFAULT_CONFIG, apiBaseUrl: "https://configured.invalid", apiUsername: "opencode", apiPassword: native.password })
    const call = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce("OPENCODE_PROFILE_REENTER_CREDENTIALS: enter custom credentials")
    expect(await hydrateOpenCodeProfile(call)).toEqual({
      connection: { apiBaseUrl: "https://configured.invalid", apiUsername: "opencode", apiPassword: "" },
      needsCredentials: true,
    })
    // Preserve the legacy marker until an explicit save so a reboot cannot select a different backend.
    expect(ConfigStorage.load().apiBaseUrl).toBe("https://configured.invalid")
  })

  it("only publishes a saved profile after the native write succeeds", async () => {
    const connection = { apiBaseUrl: "https://configured.invalid/team/", apiUsername: "me", apiPassword: "pw" }
    const call = vi.fn()
      .mockRejectedValueOnce("write failed")
      .mockResolvedValueOnce({ kind: "custom", baseUrl: "https://configured.invalid/team", username: "me", password: "pw" })
    await expect(saveDesktopOpenCodeProfile(connection, call)).rejects.toBe("write failed")
    expect(await saveDesktopOpenCodeProfile(connection, call)).toEqual({ ...connection, apiBaseUrl: "https://configured.invalid/team" })
    expect(call).toHaveBeenLastCalledWith("save_opencode_profile", {
      profile: { kind: "custom", baseUrl: "https://configured.invalid/team", username: "me", password: "pw" },
    })
  })

  it("rejects the managed secret for a custom health check", () => {
    expect(() => connectionForOpenCodeTest({ apiBaseUrl: "https://configured.invalid", apiPassword: native.password }))
      .toThrow("custom OpenCode service")
  })
})
