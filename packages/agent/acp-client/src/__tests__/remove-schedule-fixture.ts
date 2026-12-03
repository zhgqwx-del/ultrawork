import { rm } from "node:fs/promises"

export async function removeScheduleFixture(directory: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      // The pinned Bun release does not honor recursive rm's retry options.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY" || attempt === 6) throw error
      // Bun 1.3.12 can retain uncached SQLite statements after close until GC (oven-sh/bun#36572).
      if (attempt === 0) Bun.gc(true)
      await Bun.sleep(50 * (attempt + 1))
    }
  }
}
