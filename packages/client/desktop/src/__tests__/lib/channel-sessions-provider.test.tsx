import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, act } from "@testing-library/react"

const { invoke, isNativeDesktop } = vi.hoisted(() => ({ invoke: vi.fn(), isNativeDesktop: vi.fn() }))

vi.mock("@/lib/sidecar-ports", () => ({ gatewayBaseUrl: () => "/channel" }))
vi.mock("@/lib/sidecar-auth", () => ({ sidecarAuthHeaders: () => ({}) }))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

import { ChannelSessionsProvider } from "@/lib/channel-sessions-context"

const okEmpty = { ok: true, json: async () => ({ sessions: [] }) } as unknown as Response

describe("ChannelSessionsProvider retry cadence (integration)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    isNativeDesktop.mockReset().mockReturnValue(false)
    invoke.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // advance virtual time inside act() so React state updates from the tick don't warn
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  it("waits for native Gateway readiness before making the first proxied request", async () => {
    let ready!: (port: number) => void
    isNativeDesktop.mockReturnValue(true)
    invoke.mockReturnValue(new Promise<number>((resolve) => { ready = resolve }))
    const fetchMock = vi.fn().mockResolvedValue(okEmpty)
    vi.stubGlobal("fetch", fetchMock)

    render(<ChannelSessionsProvider><div /></ChannelSessionsProvider>)
    await advance(3000)
    expect(invoke).toHaveBeenCalledWith("wait_for_channel_gateway")
    expect(fetchMock).not.toHaveBeenCalled()

    await act(async () => ready(4097))
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/channel/sessions", expect.anything())
  })

  it("leaves the channel registry empty if native Gateway startup fails", async () => {
    isNativeDesktop.mockReturnValue(true)
    invoke.mockResolvedValue(null)
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    render(<ChannelSessionsProvider><div /></ChannelSessionsProvider>)
    await advance(60_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("retries ~1s after first failure, ~2s after second, then steady 30s on success", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValue(okEmpty)
    vi.stubGlobal("fetch", fetchMock)

    render(
      <ChannelSessionsProvider>
        <div />
      </ChannelSessionsProvider>,
    )

    // Mount fires the first fetch immediately; flush its rejection so the retry schedules.
    await advance(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Discriminator vs. the OLD behavior (first failure → 30s): the 2nd fetch must NOT
    // have happened yet just before 1s, and MUST happen right at 1s.
    await advance(999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Second failure doubles the delay to ~2s.
    await advance(1999)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Third fetch succeeds → next poll is the steady 30s, not a fast retry.
    await advance(29_999)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await advance(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it("stops polling after unmount (no leaked timer / no setState after cancel)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"))
    vi.stubGlobal("fetch", fetchMock)

    const { unmount } = render(
      <ChannelSessionsProvider>
        <div />
      </ChannelSessionsProvider>,
    )
    await advance(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    unmount()
    // A retry was scheduled (~1s); after unmount it must never fire again.
    await advance(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
