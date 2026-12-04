import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, expect, test, vi } from "vitest"
import { LeftSidebar } from "@/components/layout/left-sidebar"
import { isMacOS } from "@/lib/platform"

const { invoke, sidebarPreference } = vi.hoisted(() => ({ invoke: vi.fn(), sidebarPreference: { startsOpen: true } }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/lib/desktop-runtime", () => ({ isNativeDesktop: () => true }))
vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (key: string) => key, language: "en" }) }))
vi.mock("@/components/layout/sidebar-context", () => ({ isSettingsPath: (path: string) => path === "/settings",
  useSidebar: () => {
    const [leftOpen, setLeftOpen] = useState(sidebarPreference.startsOpen)
    return { leftOpen, setLeftOpen, getReturnPath: () => "/" }
  },
}))
vi.mock("@/components/layout/top-bar", () => ({ TopBar: () => null }))
vi.mock("@/components/settings/settings-popover", () => ({ SettingsPopover: () => null }))
vi.mock("@/lib/config-context", () => ({ useConfig: () => ({ config: {
  language: "en", planAutoReveal: false, notifySystem: true, notifySound: true, notifyFlash: true,
}, updateConfig: () => {} }) }))
vi.mock("@/lib/theme-context", () => ({ useTheme: () => ({ theme: "system", setTheme: () => {} }) }))
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ workspacePath: "/active" }) }))
vi.mock("@/lib/team-sessions-context", () => ({ useTeamSessions: () => ({ entryOf: () => undefined }) }))
vi.mock("@/lib/channel-sessions-context", () => ({ useChannelSessions: () => ({ entryOf: () => undefined }) }))
vi.mock("@/lib/use-favorites", () => ({ useFavorites: () => ({ isFavorite: () => false }) }))
vi.mock("@/lib/use-unread", () => ({ useUnread: () => ({ isUnread: () => false }) }))
vi.mock("@/lib/draft-context", () => ({ useDraftDispatch: () => ({ dropDraft: () => {} }) }))
vi.mock("@/lib/sessions-context", () => ({ useSessionsContext: () => {
  const [search, setSearch] = useState("")
  return {
    sessions: [
      { id: "ses_ordinary", title: "Ordinary report", time: { updated: Date.now() } },
      { id: "ses_scheduled", title: "Scheduled report", time: { updated: Date.now() } },
    ],
    loading: false,
    activeSessionIds: new Set(),
    search,
    setSearch,
    hasMore: false,
  }
} }))

afterEach(() => { cleanup(); invoke.mockReset(); sidebarPreference.startsOpen = true })

test("Sidebar links to scheduled tasks, marks waiting runs and hides only scheduled sessions from recent chats", async () => {
  invoke.mockImplementation(async (command, { operation } = {}) => command === "scheduling_request" && operation === "sessions"
    ? { sessionIds: ["ses_scheduled"], pendingCount: 1 } : undefined)
  render(<MemoryRouter><LeftSidebar /></MemoryRouter>)
  expect(screen.getByRole("link", { name: "sidebar.scheduled" })).toHaveAttribute("href", "/scheduling")
  await waitFor(() => expect(screen.queryByText("Scheduled report")).not.toBeInTheDocument())
  expect(screen.getByText("Ordinary report")).toBeInTheDocument()
  expect(screen.getByLabelText("schedule.pendingBadge")).toHaveTextContent("1")
  expect(invoke).toHaveBeenCalledWith("scheduling_request", { operation: "sessions", payload: { workspace: "/active" } })
})

test("AC-SCHED-028: only the current destination is highlighted as the sidebar navigates", async () => {
  const user = userEvent.setup()
  render(
    <MemoryRouter>
      <LeftSidebar />
      <Routes>
        <Route path="/" element={<h1>Home</h1>} />
        <Route path="/scheduling" element={<h1>Scheduled tasks</h1>} />
        <Route path="/session/:id" element={<h1>Existing session</h1>} />
      </Routes>
    </MemoryRouter>,
  )

  const create = screen.getByRole("button", { name: "sidebar.newTask" })
  const scheduled = screen.getByRole("link", { name: "sidebar.scheduled" })
  const session = screen.getByText("Ordinary report").closest("[data-session-row]")

  expect(screen.getByRole("heading", { name: "Home" })).toBeVisible()
  expect(create).not.toHaveAttribute("aria-current")
  expect(create).not.toHaveClass("bg-[var(--sidebar-accent-hover)]")
  expect(create).not.toHaveClass("bg-[var(--sidebar-accent)]")
  expect(create).toHaveClass("hover:bg-[var(--sidebar-accent)]", "focus-visible:ring-2")
  expect(scheduled).not.toHaveAttribute("aria-current")

  await user.click(scheduled)
  await user.unhover(scheduled)
  expect(screen.getByRole("heading", { name: "Scheduled tasks" })).toBeVisible()
  expect(scheduled).toHaveAttribute("aria-current", "page")
  expect(create).not.toHaveAttribute("aria-current")

  await user.click(screen.getByText("Ordinary report"))
  expect(screen.getByRole("heading", { name: "Existing session" })).toBeVisible()
  expect(session).toHaveClass("bg-[var(--sidebar-accent)]")
  expect(scheduled).not.toHaveAttribute("aria-current")

  act(() => screen.getByRole("button", { name: /^brand\.name/ }).focus())
  await user.tab()
  expect(create).toHaveFocus()
  await user.keyboard("{Enter}")
  expect(screen.getByRole("heading", { name: "Home" })).toBeVisible()
  expect(session).not.toHaveClass("bg-[var(--sidebar-accent)]")
})

test("Expanded sidebar keeps task actions visible, groups extensions and puts search with history", async () => {
  render(<MemoryRouter initialEntries={["/scheduling"]}><LeftSidebar /></MemoryRouter>)

  const navigation = within(screen.getByRole("navigation"))
  const create = navigation.getByRole("button", { name: "sidebar.newTask" })
  const scheduled = navigation.getByRole("link", { name: "sidebar.scheduled" })
  const extensions = navigation.getByRole("button", { name: "sidebar.extensions" })
  const history = within(screen.getByRole("region", { name: "sidebar.history" }))
  const search = history.getByRole("button", { name: "sidebar.search" })

  expect(create).toHaveTextContent("sidebar.newTask")
  expect(scheduled).toHaveAttribute("aria-current", "page")
  expect(scheduled).toHaveClass("flex", "min-w-0")
  expect(extensions).toHaveAttribute("aria-haspopup", "menu")
  expect(screen.queryByRole("button", { name: "settingsPage.channels" })).not.toBeInTheDocument()
  expect(search).toHaveAttribute("aria-expanded", "false")

  fireEvent.click(search)
  expect(search).toHaveAttribute("aria-expanded", "true")
  expect(history.getByPlaceholderText("sidebar.searchPlaceholder")).toHaveFocus()

  act(() => extensions.focus())
  fireEvent.keyDown(extensions, { key: "Enter" })
  const menu = within(await screen.findByRole("menu"))
  expect(menu.getAllByRole("menuitem").map((entry) => entry.textContent)).toEqual([
    "settingsPage.channels", "settingsPage.services", "settingsPage.skills", "settingsPage.tools",
  ])
})

test("Collapsed sidebar retains the task and extension controls as named icons", () => {
  render(<MemoryRouter initialEntries={["/settings"]}><LeftSidebar /></MemoryRouter>)

  const scheduled = screen.getByRole("link", { name: "sidebar.scheduled" })
  expect(scheduled).toHaveAttribute("href", "/scheduling")
  expect(scheduled).toHaveClass("size-9")
  expect(scheduled).not.toHaveTextContent("sidebar.scheduled")
  expect(screen.getByRole("button", { name: "sidebar.newTask" })).toBeInTheDocument()
  for (const section of ["channels", "services", "skills", "tools"]) {
    expect(screen.getByRole("button", { name: `settingsPage.${section}` })).toBeInTheDocument()
  }
})

test("Find opens history search from the collapsed sidebar and Escape resets the filter", () => {
  sidebarPreference.startsOpen = false
  render(<MemoryRouter><LeftSidebar /></MemoryRouter>)
  const find = { key: "f", metaKey: isMacOS, ctrlKey: !isMacOS }

  expect(fireEvent.keyDown(document.body, find)).toBe(false)
  const input = screen.getByRole("textbox", { name: "sidebar.search" })
  expect(input).toHaveFocus()
  fireEvent.change(input, { target: { value: "ordinary" } })
  expect(screen.queryByText("Scheduled report")).not.toBeInTheDocument()

  fireEvent.click(document.body)
  expect(input).toHaveValue("ordinary")
  fireEvent.keyDown(input, { key: "Escape" })
  expect(screen.queryByRole("textbox", { name: "sidebar.search" })).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: "sidebar.search" })).toHaveFocus()
  expect(screen.getByText("Scheduled report")).toBeInTheDocument()
})

test("Clear keeps search focused, while leaving an empty search hides it", () => {
  render(<MemoryRouter><LeftSidebar /></MemoryRouter>)
  const trigger = screen.getByRole("button", { name: "sidebar.search" })
  fireEvent.click(trigger)
  const input = screen.getByRole("textbox", { name: "sidebar.search" })
  fireEvent.change(input, { target: { value: "ordinary" } })
  fireEvent.click(screen.getByRole("button", { name: "sidebar.clearSearch" }))
  expect(input).toHaveValue("")
  expect(input).toHaveFocus()
  expect(screen.getByText("Scheduled report")).toBeInTheDocument()

  fireEvent.click(document.body)
  expect(trigger).toHaveAttribute("aria-expanded", "false")
  expect(input).not.toBeInTheDocument()

  fireEvent.click(trigger)
  const heading = screen.getByRole("heading", { name: "sidebar.history" })
  fireEvent.click(heading)
  expect(trigger).toHaveAttribute("aria-expanded", "false")
  expect(screen.queryByRole("textbox", { name: "sidebar.search" })).not.toBeInTheDocument()
})

test("Find leaves an editor's key handling intact", () => {
  render(<MemoryRouter><LeftSidebar /><textarea aria-label="Composer" /></MemoryRouter>)
  const composer = screen.getByRole("textbox", { name: "Composer" })
  composer.focus()
  expect(fireEvent.keyDown(composer, { key: "f", metaKey: isMacOS, ctrlKey: !isMacOS })).toBe(true)
  expect(composer).toHaveFocus()
  expect(screen.queryByRole("textbox", { name: "sidebar.search" })).not.toBeInTheDocument()
})
