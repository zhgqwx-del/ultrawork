/** Browser fixtures opt in explicitly; a broken native IPC is never a fallback. */
export function isNativeDesktop(): boolean {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return false
  const fixture = (window as Window & { __ULTRAWORK_BROWSER_TEST__?: boolean }).__ULTRAWORK_BROWSER_TEST__
  return !(import.meta.env.DEV && fixture === true)
}
