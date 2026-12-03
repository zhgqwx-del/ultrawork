// DelegateDock per-session scoping (discussions/022 Issue 2 root fix): the dock
// shows only delegates whose ownerSessionId matches THIS session, so two teams in
// one workspace never cross-show. Delegates without an ownerSessionId fall back to
// workspace scope.
import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, act, fireEvent, screen, waitFor } from "@testing-library/react"
import type { DelegateRecord } from "@/lib/orchestration-client"

vi.mock("@/lib/i18n-context", () => ({ useI18n: () => ({ t: (k: string) => k }) }))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

let captured: ((e: unknown) => void) | null = null
const sendReply = vi.hoisted(() => vi.fn(async (_delegateId: string, _body: unknown) => {}))
vi.mock("@/lib/orchestration-client", () => ({
  subscribeDelegateEvents: (h: (e: unknown) => void) => { captured = h; return () => {} },
  replyDelegateInteraction: sendReply,
}))

import { DelegateDock } from "@/components/chat/delegate-dock"
import { useDelegateRows } from "@/lib/use-delegate-rows"

// The subscription lives in useDelegateRows now (ADR-048: the dock gets re-parented
// by the maximized preview, and owning state there dropped pending child
// permissions on remount). Drive the pair together — that's what SessionPage mounts.
function Dock({ workspacePath, sessionId }: { workspacePath: string | null; sessionId?: string }) {
  return <DelegateDock rows={useDelegateRows(sessionId, workspacePath)} />
}

function rec(id: string, owner: string | undefined, task: string, workspace = "/ws"): DelegateRecord {
  return { id, agentId: "acp:claude", task, workspace, status: "running", ownerSessionId: owner, startedAt: 1 }
}
const snapshot = (delegates: DelegateRecord[]) => ({ type: "delegate.snapshot", properties: { delegates } })

beforeEach(() => { captured = null; sendReply.mockClear() })

describe("DelegateDock — owner-session scoping (discussions/022)", () => {
  it("shows only delegates owned by THIS session; hides another team's in the same workspace", () => {
    const { container } = render(<Dock workspacePath="/ws" sessionId="ses_A" />)
    act(() => captured!(snapshot([rec("d1", "ses_A", "MINE"), rec("d2", "ses_B", "THEIRS")])))
    const text = container.textContent ?? ""
    expect(text).toContain("MINE")
    expect(text).not.toContain("THEIRS") // team B's delegate must NOT cross-show
  })

  it("falls back to workspace scope for delegates without an ownerSessionId", () => {
    const { container } = render(<Dock workspacePath="/ws" sessionId="ses_A" />)
    act(() => captured!(snapshot([rec("d3", undefined, "LEGACY", "/ws"), rec("d4", undefined, "OTHERWS", "/other")])))
    const text = container.textContent ?? ""
    expect(text).toContain("LEGACY")
    expect(text).not.toContain("OTHERWS")
  })

  it("hydrates the current Team's permission and question, then clears stale asks on reconnect", async () => {
    render(<Dock workspacePath="/ws" sessionId="ses_A" />)
    const mine = { ...rec("d1", "ses_A", "My child"), agentId: "opencode:default", sessionId: "child-one" }
    const other = { ...rec("d2", "ses_B", "Other child"), sessionId: "child-two" }
    const permission = (delegate: DelegateRecord, label: string) => ({
      delegateId: delegate.id,
      sessionId: delegate.sessionId,
      kind: "permission",
      request: { id: "shared-id", sessionID: delegate.sessionId, permission: label, patterns: [] },
    })
    const question = {
      delegateId: mine.id,
      sessionId: mine.sessionId,
      kind: "question",
      request: { id: "question-id", sessionID: mine.sessionId, questions: [{ header: "Child prompt", question: "Pick a folder", options: [{ label: "Documents" }] }] },
    }
    const hydrated = (interactions: unknown[]) => ({
      type: "delegate.snapshot", properties: { delegates: [mine, other], interactions },
    })
    act(() => captured!(hydrated([permission(mine, "my pending edit"), question, permission(other, "external pending edit")])))
    expect(screen.getByText("my pending edit")).toBeTruthy()
    expect(screen.queryByText("external pending edit")).toBeNull()
    expect(screen.getByText("Pick a folder")).toBeTruthy()
    fireEvent.click(screen.getByText("Documents"))
    fireEvent.click(screen.getByText("question.submit"))
    await waitFor(() => expect(sendReply).toHaveBeenCalledWith(mine.id, {
      kind: "question", requestId: "question-id", sessionId: mine.sessionId,
      ownerSessionId: "ses_A", workspace: "/ws", answers: [["Documents"]],
    }))
    fireEvent.click(screen.getByText("orchestration.perm.once"))
    await waitFor(() => expect(sendReply).toHaveBeenCalledWith(mine.id, {
      kind: "permission", requestId: "shared-id", sessionId: mine.sessionId,
      ownerSessionId: "ses_A", workspace: "/ws", reply: "once",
    }))
    act(() => captured!(hydrated([permission(mine, "my pending edit"), question])))
    act(() => captured!(hydrated([])))
    expect(screen.queryByText("my pending edit")).toBeNull()
    expect(screen.queryByText("Pick a folder")).toBeNull()
  })
})
