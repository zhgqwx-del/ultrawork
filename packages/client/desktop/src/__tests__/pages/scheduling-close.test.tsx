import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createMemoryRouter, Outlet, RouterProvider } from "react-router-dom"
import { afterEach, expect, test, vi } from "vitest"
import { SidebarProvider } from "@/components/layout/sidebar-context"
import { DraftProvider } from "@/lib/draft-context"
import { ScheduledTasksPage } from "@/pages/ScheduledTasks"
import { SettingsPage } from "@/pages/Settings"

vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => false }))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ setWorkspace: vi.fn() }) }))
vi.mock("@/lib/agent-context", () => ({ useAgents: () => ({ agents: [], bindSessionAgent: vi.fn() }) }))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({
  config: { apiBaseUrl: "auto", language: "en", planAutoReveal: false, notifySystem: true, notifySound: true, notifyFlash: true },
  updateConfig: vi.fn(),
}) }))
vi.mock("@/lib/theme-context", () => ({ useTheme: () => ({ theme: "system", setTheme: vi.fn() }) }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (key: string) => key, language: "en" }) }))
vi.mock("@/lib/sse-context", () => ({ useConnector: () => ({}) }))

afterEach(cleanup)

function openAt(path: string) {
  const router = createMemoryRouter([{
    element: <SidebarProvider><Outlet /></SidebarProvider>,
    children: [
      { path: "/", element: <p>Home</p> },
      { path: "/session/:id", element: <p>Chat</p> },
      { path: "/settings", element: <SettingsPage /> },
      { path: "/scheduling", element: <ScheduledTasksPage /> },
    ],
  }], { initialEntries: [path] })
  render(<DraftProvider><RouterProvider router={router} /></DraftProvider>)
  return router
}

async function closeSchedule() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "aria.closeScheduledTasks" })))
}

test("closing a direct schedule link opens Home", async () => {
  const router = openAt("/scheduling?jobId=60712914-b18d-4d0d-90df-9df164833b31")
  await closeSchedule()
  expect(router.state.location.pathname).toBe("/")
})

test("closing after changing the schedule filter restores the original chat URL", async () => {
  const router = openAt("/session/current?view=work#draft")
  await act(() => router.navigate("/scheduling"))
  await act(() => router.navigate("/scheduling?jobId=60712914-b18d-4d0d-90df-9df164833b31"))
  await closeSchedule()
  expect(router.state.location).toMatchObject({ pathname: "/session/current", search: "?view=work", hash: "#draft" })
})

test("AC-SCHED-001: the Manage scheduled tasks link opens the scheduler and closes back to General", async () => {
  const router = openAt("/session/current")
  await act(() => router.navigate("/settings", { state: { section: "privacy" } }))
  fireEvent.click(screen.getByRole("button", { name: "settingsPage.general" }))
  const link = screen.getByRole("link", { name: "settingsPage.manageScheduledTasks" })
  expect(link).toHaveAttribute("href", "/scheduling")
  fireEvent.click(link)
  expect(screen.getByRole("heading", { name: "sidebar.scheduled" })).toBeInTheDocument()
  await closeSchedule()
  expect(router.state.location).toMatchObject({ pathname: "/settings", state: { section: "general" } })
  expect(screen.getByRole("heading", { name: "settingsPage.general" })).toBeInTheDocument()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Close$/ })))
  expect(router.state.location.pathname).toBe("/session/current")
})

test("visiting Settings from a schedule and closing both returns to the original chat", async () => {
  const router = openAt("/session/current")
  const scheduleURL = "/scheduling?jobId=60712914-b18d-4d0d-90df-9df164833b31"
  await act(() => router.navigate(scheduleURL))
  await act(() => router.navigate("/settings"))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Close$/ })))
  expect(router.state.location.pathname + router.state.location.search).toBe(scheduleURL)
  await closeSchedule()
  expect(router.state.location.pathname).toBe("/session/current")
})

test("reopening the scheduler through Settings unwinds each page without a return loop", async () => {
  const router = openAt("/session/current")
  await act(() => router.navigate("/scheduling"))
  await act(() => router.navigate("/settings"))
  await act(() => router.navigate("/scheduling"))
  await closeSchedule()
  expect(router.state.location.pathname).toBe("/settings")
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Close$/ })))
  expect(router.state.location.pathname).toBe("/scheduling")
  await closeSchedule()
  expect(router.state.location.pathname).toBe("/session/current")
})

test("browser Back between nested pages restores the source before closing", async () => {
  const router = openAt("/session/current")
  await act(() => router.navigate("/scheduling"))
  await act(() => router.navigate("/settings"))
  await act(() => router.navigate("/scheduling"))
  await act(() => router.navigate(-1))
  expect(router.state.location.pathname).toBe("/settings")
  await act(async () => fireEvent.click(screen.getByRole("button", { name: /^Close$/ })))
  expect(router.state.location.pathname).toBe("/scheduling")
  await closeSchedule()
  expect(router.state.location.pathname).toBe("/session/current")
})
