import { useEffect, useState } from "react"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { schedulingClient } from "@/lib/scheduling-client"

const noSessions: ReadonlySet<string> = new Set()
const pollInterval = 15_000

export function useScheduledSessions(workspace: string | null) {
  const [snapshot, setSnapshot] = useState<{ workspace: string; sessionIds: Set<string>; pendingCount: number }>()

  useEffect(() => {
    if (!workspace || !isNativeDesktop()) return
    const directory = workspace
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const current = await schedulingClient.sessions(directory)
        if (active) setSnapshot({ workspace: directory, sessionIds: new Set(current.sessionIds), pendingCount: current.pendingCount })
      } catch {
        // Keep the latest successful workspace snapshot while the sidecar restarts.
      } finally {
        if (active) timer = setTimeout(() => void refresh(), pollInterval)
      }
    }
    void refresh()
    return () => { active = false; clearTimeout(timer) }
  }, [workspace])

  return {
    scheduledIds: snapshot?.workspace === workspace ? snapshot.sessionIds : noSessions,
    pendingCount: snapshot?.pendingCount ?? 0,
  }
}
