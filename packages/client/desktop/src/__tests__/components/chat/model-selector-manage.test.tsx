import { describe, it, expect, vi, beforeEach } from "vitest"
import { act, render, screen, fireEvent } from "@testing-library/react"
import type { Provider } from "@agent/api-client"

const h = vi.hoisted(() => ({ getProviders: vi.fn<() => Promise<Provider[]>>(), useApi: vi.fn() }))

const api = { getProviders: h.getProviders }
vi.mock("@/lib/use-api", () => ({ useApi: h.useApi }))
vi.mock("@/lib/i18n-context", () => ({
  useI18n: () => ({ t: (k: string) => k, language: "en", setLanguage: vi.fn() }),
}))

import { ModelSelector, clearModelCache } from "@/components/chat/model-selector"

beforeEach(() => {
  h.getProviders.mockReset().mockResolvedValue([])
  h.useApi.mockReset().mockReturnValue(api)
  clearModelCache() // reset the module-level TTL cache between tests
})

describe("ModelSelector manage entry (deep-link wiring)", () => {
  it("invokes onOpenModelDialog when the manage button is clicked", async () => {
    const onOpenModelDialog = vi.fn()
    render(
      <ModelSelector
        currentModel="openai/gpt-4"
        onModelChange={vi.fn()}
        onOpenModelDialog={onOpenModelDialog}
      />
    )
    // Open the popover (the manage button lives in the popover content)
    fireEvent.click(screen.getByRole("button"))
    const manage = await screen.findByText("model.manage")
    fireEvent.click(manage)
    expect(h.getProviders).toHaveBeenCalledExactlyOnceWith()
    expect(onOpenModelDialog).toHaveBeenCalledTimes(1)
  })

  it("omits the manage button when no onOpenModelDialog is provided", async () => {
    render(<ModelSelector currentModel="openai/gpt-4" onModelChange={vi.fn()} />)
    fireEvent.click(screen.getByRole("button"))
    // wait for the popover to settle on its empty state, then assert no manage entry
    await screen.findByText("model.noModels")
    expect(screen.queryByText("model.manage")).toBeNull()
  })
})

function providers(modelName: string): Provider[] {
  return [{ id: "fixture", name: "Provider", connected: ["model"], models: [{ id: "model", name: modelName }] }]
}

it("AC-SCHED-001/009: changing scoped workspace or backend discards earlier choices and in-flight responses", async () => {
  let finishOld: (models: Provider[]) => void = () => {}
  h.getProviders.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve }))
    .mockResolvedValueOnce(providers("Current workspace"))
  const onModelChange = vi.fn()
  const { rerender } = render(<ModelSelector workspace="/old" currentModel="" onModelChange={onModelChange} />)
  fireEvent.click(screen.getByRole("button", { name: "model.noModel" }))
  expect(h.getProviders).toHaveBeenCalledExactlyOnceWith("/old")

  rerender(<ModelSelector workspace="/current" currentModel="" onModelChange={onModelChange} />)
  expect(await screen.findByRole("button", { name: /Current workspace/ })).toBeInTheDocument()
  await act(async () => finishOld(providers("Late workspace")))
  expect(screen.queryByRole("button", { name: /Late workspace/ })).not.toBeInTheDocument()

  const nextBackend = { getProviders: vi.fn().mockResolvedValue(providers("Current backend")) }
  h.useApi.mockReturnValue(nextBackend)
  rerender(<ModelSelector workspace="/current" currentModel="" onModelChange={onModelChange} />)
  expect(screen.queryByRole("button", { name: /Current workspace/ })).not.toBeInTheDocument()
  expect(await screen.findByRole("button", { name: /Current backend/ })).toBeInTheDocument()
  expect(nextBackend.getProviders).toHaveBeenCalledExactlyOnceWith("/current")
})
