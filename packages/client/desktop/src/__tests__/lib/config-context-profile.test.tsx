import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ConfigProvider, useConfig } from "@/lib/config-context"
import { AUTO_API_BASE_URL, ConfigStorage, resolveApiBaseUrl } from "@/lib/config"
import { __setSidecarCredentialsForTest } from "@/lib/sidecar-auth"
import { OpenCodeConnectionSettings } from "@/components/settings/opencode-connection-settings"
import { I18nProvider } from "@/lib/i18n-context"

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))

const managed = { username: "opencode", password: "native-managed-secret" }
const selected = { apiBaseUrl: "https://example.invalid/engine", apiUsername: "account", apiPassword: "custom-secret" }
const nativeProfile = { kind: "custom", baseUrl: selected.apiBaseUrl, username: selected.apiUsername, password: selected.apiPassword }

beforeEach(() => {
  localStorage.clear()
  invokeMock.mockReset()
  __setSidecarCredentialsForTest(managed)
})

afterEach(() => {
  __setSidecarCredentialsForTest(null)
  vi.unstubAllGlobals()
})

it("AC-SCHED-009/024: an open chat reads the native override only after Settings successfully saves it", async () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ConfigProvider initialOpenCodeProfile={{
      connection: { apiBaseUrl: AUTO_API_BASE_URL, apiUsername: managed.username, apiPassword: managed.password },
      needsCredentials: false,
    }}>{children}</ConfigProvider>
  )
  const { result } = renderHook(useConfig, { wrapper })
  invokeMock.mockRejectedValueOnce("brand write failed")
  await act(async () => {
    await expect(result.current.saveOpenCodeConnection(selected)).rejects.toBe("brand write failed")
  })
  expect(result.current.config.apiBaseUrl).toBe(AUTO_API_BASE_URL)
  const saved = Promise.withResolvers<typeof nativeProfile>()
  invokeMock.mockReturnValueOnce(saved.promise)
  const pending = result.current.saveOpenCodeConnection(selected)
  expect(result.current.config.apiBaseUrl).toBe(AUTO_API_BASE_URL)
  await act(async () => {
    saved.resolve(nativeProfile)
    await pending
  })
  expect(result.current.config).toMatchObject(selected)
  expect(invokeMock).toHaveBeenCalledWith("save_opencode_profile", { profile: nativeProfile })
  expect(ConfigStorage.load().apiPassword).toBe("")
  expect(ConfigStorage.load().apiBaseUrl).toBe(AUTO_API_BASE_URL)
})

it("AC-SCHED-009/024: native dev sends explicit custom connections directly, preserving the browser fixture proxy", () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {})
  expect(resolveApiBaseUrl(selected.apiBaseUrl)).toBe(selected.apiBaseUrl)
  expect(resolveApiBaseUrl(AUTO_API_BASE_URL)).toBe("")
  vi.stubGlobal("__ULTRAWORK_BROWSER_TEST__", true)
  expect(resolveApiBaseUrl(selected.apiBaseUrl)).toBe("")
})

it("a recovered legacy address stays editable until save succeeds, with no automatic connection or write", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {})
  const legacy = { ...ConfigStorage.load(), apiBaseUrl: "localhost:7777", apiUsername: "legacy", apiPassword: "old-secret", theme: "dark" as const, language: "en" as const }
  ConfigStorage.save(legacy)
  const fetchMock = vi.fn()
  const continued = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
  render(<ConfigProvider initialOpenCodeProfile={{ connection: { ...legacy, apiPassword: "" }, needsCredentials: false }}>
    <I18nProvider>
      <OpenCodeConnectionSettings recovery="invalid_legacy_address" onSaved={continued} />
    </I18nProvider>
  </ConfigProvider>)
  const address = screen.getByDisplayValue("localhost:7777")
  const save = screen.getByRole("button", { name: "Save and continue" })
  expect(screen.getByLabelText("Password")).toHaveValue("")
  fireEvent.click(save)
  expect(await screen.findByRole("alert")).toHaveTextContent("HTTP or HTTPS")
  expect(invokeMock.mock.calls.some(([command]) => command === "save_opencode_profile")).toBe(false)
  expect(fetchMock).not.toHaveBeenCalled()
  expect(ConfigStorage.load()).toEqual(legacy)

  fireEvent.change(address, { target: { value: "http://localhost:7777" } })
  invokeMock.mockRejectedValueOnce("brand write failed")
  fireEvent.click(save)
  expect(await screen.findByText("brand write failed")).toBeInTheDocument()
  expect(continued).not.toHaveBeenCalled()
  expect(ConfigStorage.load()).toEqual(legacy)

  const profile = { kind: "custom", baseUrl: "http://localhost:7777", username: "legacy", password: "" }
  invokeMock.mockResolvedValueOnce(profile)
  fireEvent.click(save)
  await waitFor(() => expect(continued).toHaveBeenCalledOnce())
  expect(invokeMock).toHaveBeenLastCalledWith("save_opencode_profile", { profile })
  expect(fetchMock).not.toHaveBeenCalled()
  expect(ConfigStorage.load()).toMatchObject({ theme: "dark", apiPassword: "" })
})
