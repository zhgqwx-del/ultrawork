export interface NativeControl {
  schedulerControlToken?: string
  deliveryControlToken?: string
}

/** Read a bounded, one-shot frame from the native parent's pipe. */
export async function readNativeControl(stream: ReadableStream<Uint8Array>, timeoutMs = 2_000): Promise<NativeControl | undefined> {
  const reader = stream.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, timeoutMs, undefined) })
  const readFrame = async () => {
    const frame = new Uint8Array(512)
    let length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      const newline = value.indexOf(10)
      const bytes = newline < 0 ? value : value.subarray(0, newline)
      if (length + bytes.length > frame.length) return
      frame.set(bytes, length)
      length += bytes.length
      if (newline < 0) continue
      const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(0, length)))
      if (payload?.schemaVersion !== 1) return
      const token = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined
      const schedulerControlToken = token(payload.schedulerControlToken)
      const deliveryControlToken = token(payload.deliveryControlToken)
      if (schedulerControlToken || deliveryControlToken) return { schedulerControlToken, deliveryControlToken }
      return
    }
  }
  try {
    return await Promise.race([readFrame(), timeout])
  } catch {
    return
  } finally {
    clearTimeout(timer)
    void reader.cancel().catch(() => {})
  }
}
