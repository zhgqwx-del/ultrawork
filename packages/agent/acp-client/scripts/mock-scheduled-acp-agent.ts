// Workspace-sensitive ACP fixture for the scheduled-chat integration tests.
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"

const output = new WritableStream<Uint8Array>({
  write: (chunk) => new Promise<void>((resolve, reject) => {
    process.stdout.write(chunk, (error) => error ? reject(error) : resolve())
  }),
})
let nextSession = 0

new AgentSideConnection((client) => ({
  async initialize() {
    return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }
  },
  async authenticate() { return {} },
  async newSession() { return { sessionId: `fixture-${++nextSession}` } },
  async prompt({ sessionId, prompt }) {
    const text = prompt.filter((part) => part.type === "text").map((part) => part.text).join("\n")
    if (text.includes("FIXTURE_TRANSPORT_FAILURE")) {
      await client.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial reply" } },
      })
      throw new Error("Fixture lost the prompt response")
    }
    const ask = (toolCallId: string) => client.requestPermission({
      sessionId,
      toolCall: { toolCallId, title: "Read fixture workspace", kind: "read" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    })
    const first = ask("fixture-call")
    if (text.includes("FIXTURE_OVERLAPPING_PERMISSIONS")) {
      const outcomes = await Promise.all([first, ask("overlap")])
      if (outcomes.some(({ outcome }) => outcome.outcome === "cancelled")) return { stopReason: "cancelled" }
    } else {
      if ((await first).outcome.outcome === "cancelled") return { stopReason: "cancelled" }
      if (text.includes("FIXTURE_SEQUENTIAL_PERMISSIONS") && (await ask("sequential")).outcome.outcome === "cancelled") {
        return { stopReason: "cancelled" }
      }
    }
    await client.sessionUpdate({
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: process.cwd() } },
    })
    return { stopReason: "end_turn" }
  },
  async cancel() {},
}), ndJsonStream(output, Bun.stdin.stream()))
