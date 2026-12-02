import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ScheduledTurnJournal, confirmedOpenCodeOutcome, type OpenCodeTurnMessage } from "../scheduling/opencode-turn.js"

const temporaryRoots: string[] = []
afterEach(() => {
  for (const path of temporaryRoots.splice(0)) rmSync(path, { recursive: true, force: true })
})

test("AC-SCHED-011: a lost acknowledgement cannot make a reopened journal authorize a second submission", () => {
  const root = mkdtempSync(join(tmpdir(), "uw-turn-journal-"))
  temporaryRoots.push(root)
  const database = join(root, "turns.sqlite")
  const entry = { key: "job:123", sessionId: "ses_run", messageId: "msg_user" }

  const first = new ScheduledTurnJournal(database)
  expect(first.prepare(entry)).toBe(true)
  expect(first.recordSubmissionIntent(entry.key)).toBe(true)
  first.close()

  const restarted = new ScheduledTurnJournal(database)
  try {
    expect(restarted.prepare({ ...entry, sessionId: "ses_duplicate" })).toBe(false)
    expect(restarted.recordSubmissionIntent(entry.key)).toBe(false)
    expect(restarted.get(entry.key)).toEqual({ ...entry, submitted: true, stopRequested: false })
  } finally {
    restarted.close()
  }
})

test("AC-SCHED-005: recording stop before submission prevents the first send", () => {
  const journal = new ScheduledTurnJournal(":memory:")
  try {
    const entry = { key: "job:123", sessionId: "ses_run", messageId: "msg_user" }
    expect(journal.prepare(entry)).toBe(true)
    journal.requestStop(entry.key)
    expect(journal.recordSubmissionIntent(entry.key)).toBe(false)
    expect(journal.get(entry.key)).toEqual({ ...entry, submitted: false, stopRequested: true })
  } finally {
    journal.close()
  }
})

const user: OpenCodeTurnMessage = {
  info: { id: "msg_user", sessionID: "ses_run", role: "user", time: { created: 1 } },
  parts: [],
}
const answer: OpenCodeTurnMessage = {
  info: { id: "msg_assistant", sessionID: "ses_run", role: "assistant", parentID: user.info.id,
    finish: "stop", time: { created: 2, completed: 3 } },
  parts: [{ id: "part", sessionID: "ses_run", messageID: "msg_assistant", type: "text", text: "Complete" }],
}

const tool: OpenCodeTurnMessage = {
  info: { ...answer.info, id: "msg_tool", finish: "tool-calls" },
  parts: [{
    id: "part_tool", sessionID: "ses_run", messageID: "msg_tool", type: "tool",
    callID: "call_write", tool: "write",
    state: { status: "completed", input: {}, output: "", title: "Write report", metadata: {},
      time: { start: 2, end: 3 } },
  }],
}
const toolFinal: OpenCodeTurnMessage = {
  info: { ...answer.info, time: { created: 4, completed: 5 } },
  parts: [{
    id: "part_finished", sessionID: "ses_run", messageID: "msg_assistant", type: "step-finish",
    reason: "stop", cost: 0, tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  }],
}
const followUpUser: OpenCodeTurnMessage = {
  info: { ...user.info, id: "msg_followup", time: { created: 6 } },
  parts: [],
}
const followUpAnswer: OpenCodeTurnMessage = {
  info: { ...answer.info, id: "msg_followup_assistant", parentID: followUpUser.info.id,
    time: { created: 7, completed: 8 }, error: { name: "APIError" } },
  parts: [],
}

const evidence = (messages: OpenCodeTurnMessage[], status?: string) =>
  confirmedOpenCodeOutcome("ses_run", "msg_user", messages, status)

test("AC-SCHED-012: only the matching finished assistant result confirms an idle turn", () => {
  expect(evidence([])).toBeUndefined()
  expect(evidence([user])).toBeUndefined()
  expect(evidence([answer])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, parentID: "msg_other" } }])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, sessionID: "ses_other" } }])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, summary: true } }])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, finish: "tool-calls" } }])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, finish: "length" } }])).toBeUndefined()
  expect(evidence([user, { ...answer, info: { ...answer.info, time: { created: 2 } } }])).toBeUndefined()
  expect(evidence([user, answer, { ...user, info: { ...user.info, id: "msg_other" } }])).toBeUndefined()
  expect(evidence([user, answer], "busy")).toBeUndefined()
  expect(evidence([user, answer], "retry")).toBeUndefined()
  expect(evidence([user, answer])).toBe("completed")
})

test("AC-SCHED-005/012: a completed error snapshot preserves failure or abort", () => {
  const messages = [user, { ...answer, info: { ...answer.info, error: { name: "MessageAbortedError" } } }]
  expect(confirmedOpenCodeOutcome("ses_run", "msg_user", messages)).toBe("aborted")
  messages[1]!.info.error = { name: "APIError" }
  expect(confirmedOpenCodeOutcome("ses_run", "msg_user", messages)).toBe("failed")
})

test("AC-SCHED-012/019: pure-tool and file-only results can confirm the original result without visible text", () => {
  expect(evidence([user, tool, toolFinal])).toBe("completed")
  // Some providers report stop for an intermediate step that still owns tools.
  expect(evidence([user, { ...tool, info: { ...tool.info, finish: "stop" } }, toolFinal])).toBe("completed")
  const fileAnswer: OpenCodeTurnMessage = {
    ...answer,
    parts: [{
      id: "part_file", sessionID: "ses_run", messageID: "msg_assistant", type: "file",
      mime: "text/plain", url: "data:text/plain,report", filename: "report.txt",
    }],
  }
  expect(evidence([user, fileAnswer])).toBe("completed")
  expect(evidence([user, { ...fileAnswer, parts: [{ ...fileAnswer.parts[0]!, messageID: "msg_elsewhere" }] }]))
    .toBeUndefined()
})

test("AC-SCHED-012: idle and incomplete or unrelated tool evidence do not confirm a result", () => {
  expect(evidence([user, tool])).toBeUndefined()
  expect(evidence([user, { ...tool, info: { ...tool.info, finish: "stop" } }])).toBeUndefined()
  expect(evidence([user, toolFinal])).toBeUndefined()
  expect(evidence([user, tool, { ...toolFinal, parts: [] }])).toBeUndefined()
  expect(evidence([user, { ...answer, parts: [{ ...answer.parts[0]!, ignored: true }] }])).toBeUndefined()
  expect(evidence([user, { ...answer, parts: [{ ...answer.parts[0]!, messageID: "msg_elsewhere" }] }]))
    .toBeUndefined()
  const patch = { id: "part_patch", sessionID: "ses_run", messageID: "msg_assistant", type: "patch",
    hash: "fixture", files: ["report.txt"] } as const
  expect(evidence([user, { ...toolFinal, parts: [toolFinal.parts[0]!, patch] }])).toBeUndefined()
  expect(evidence([user, tool, { ...toolFinal, parts: [{ ...toolFinal.parts[0]!, sessionID: "ses_elsewhere" }] }]))
    .toBeUndefined()
  expect(evidence([user, { ...tool, info: { ...tool.info, parentID: "msg_elsewhere" } }, toolFinal])).toBeUndefined()
  const toolPart = tool.parts[0]!
  for (const state of [
    { status: "pending", input: {}, raw: "" },
    { status: "running", input: {}, time: { start: 2 } },
    { status: "error", input: {}, error: "User rejected", time: { start: 2, end: 3 } },
    { status: "completed" },
    undefined,
  ]) {
    const incomplete = { ...tool, parts: [{ ...toolPart, state }] }
    expect(evidence([user, incomplete, toolFinal])).toBeUndefined()
  }
  expect(evidence([user, tool, toolFinal], "busy")).toBeUndefined()
})

test("AC-SCHED-019: later chat cannot replace the scheduled result or settle an ambiguous original turn", () => {
  expect(evidence([user, tool, toolFinal, followUpUser, followUpAnswer])).toBe("completed")
  const abort = { ...answer, info: { ...answer.info, error: { name: "MessageAbortedError" } } }
  expect(evidence([user, abort, followUpUser, followUpAnswer])).toBe("aborted")
  expect(evidence([user, tool, followUpUser, followUpAnswer])).toBeUndefined()
  expect(evidence([user, answer, followUpUser, followUpAnswer], "busy")).toBeUndefined()
  const overlapping = { ...answer, info: { ...answer.info, time: { created: 2, completed: 8 } } }
  expect(evidence([user, overlapping, followUpUser, followUpAnswer])).toBeUndefined()
  const oldReplyOutsideOriginalTurn = { ...answer, info: { ...answer.info, id: "msg_late" } }
  expect(evidence([user, answer, followUpUser, followUpAnswer, oldReplyOutsideOriginalTurn])).toBeUndefined()
  expect(evidence([user, user, answer, followUpUser, followUpAnswer])).toBeUndefined()
})
