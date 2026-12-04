import { invoke } from "@tauri-apps/api/core"
import { OPENCODE_DEFAULT_AGENT_ID } from "@agent/connector"
import { isAutoApiBaseUrl } from "./config"
import { isAbsolutePath } from "./path-utils"
import { scheduledMode, type ScheduledMode, type TaskDefinition } from "./scheduling-client"

export function canScheduleExecutor(definition: Pick<TaskDefinition, "agentId" | "mode">, { agents, modes, managed }: {
  agents: readonly { id: string; source: string }[]
  modes: readonly ScheduledMode[]
  managed: boolean
}): boolean {
  const { agentId, mode } = definition
  const isExternal = (id: string) => agents.some((agent) => agent.source === "acp" && agent.id === id)
  if (!modes.includes(scheduledMode(definition)) || (agentId !== OPENCODE_DEFAULT_AGENT_ID && !isExternal(agentId))) return false
  if (mode.kind === "single") return true
  const onRoster = (id: string) => (managed && id === OPENCODE_DEFAULT_AGENT_ID) || isExternal(id)
  return onRoster(agentId) && mode.memberIds.length > 0 && mode.memberIds.every(onRoster)
}

export async function validateScheduleWorkspace(definition: Pick<TaskDefinition, "workspace" | "agentId">, apiBaseUrl: string): Promise<void> {
  const { workspace, agentId } = definition
  if (!isAbsolutePath(workspace) || workspace.includes("\0")) throw "workspace_unavailable"
  if (isAutoApiBaseUrl(apiBaseUrl) || agentId !== OPENCODE_DEFAULT_AGENT_ID) {
    if (!await invoke<boolean>("check_directory_exists", { path: workspace })) throw "workspace_unavailable"
  }
}
