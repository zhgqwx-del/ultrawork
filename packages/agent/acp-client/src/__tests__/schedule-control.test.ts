import { expect, test } from "bun:test"
import { readScheduleControl } from "../scheduling/schedule-control"

const fixtureToken = "ad".repeat(32)
const frame = (token = fixtureToken) => JSON.stringify({ schemaVersion: 1, schedulerControlToken: token }) + "\n"
const encoder = new TextEncoder()

test("AC-SCHED-013: accepts a bounded token split among pipe writes without waiting for EOF", async () => {
  const payload = frame()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload.slice(0, 29)))
      controller.enqueue(encoder.encode(payload.slice(29)))
    },
  })
  expect(await readScheduleControl(stream, 200)).toBe(fixtureToken)
})

test("AC-SCHED-013: rejects malformed, short, and overlong bootstrap frames", async () => {
  for (const input of [frame("short"), "{bad json}\n", "x".repeat(1024) + "\n"]) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(input))
        controller.close()
      },
    })
    expect(await readScheduleControl(stream, 200)).toBeUndefined()
  }
})

test("AC-SCHED-015: an open pipe without a full frame cannot strand ACP startup", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(frame().slice(0, -1))) },
  })
  expect(await readScheduleControl(stream, 10)).toBeUndefined()
})
