import { readNativeControl } from "@agent/brand/node"

export async function readScheduleControl(stream: ReadableStream<Uint8Array>, timeoutMs = 2_000) {
  return (await readNativeControl(stream, timeoutMs))?.schedulerControlToken
}
