import React from "react"
import ReactDOM from "react-dom/client"
import { RouterProvider } from "react-router-dom"
import { Toaster } from "sonner"
import { ConfigProvider } from "./lib/config-context"
import { ThemeProvider, useTheme } from "./lib/theme-context"
import { I18nProvider } from "./lib/i18n-context"
import { ModelProvider } from "./lib/model-context"
import { WorkspaceProvider } from "./lib/workspace-context"
import { SSEProvider } from "./lib/sse-context"
import { AgentProvider } from "./lib/agent-context"
import { DraftProvider } from "./lib/draft-context"
import { router } from "./router"
import { openStartupGate } from "./lib/startup-gate"
import { StartupBlocked } from "./components/startup-blocked"
import { OpenCodeConnectionSettings } from "./components/settings/opencode-connection-settings"
import { beginBootTracking, dismissSplashWhenReady } from "./lib/boot-splash"
import "./index.css"

function ThemedToaster() {
  const { resolvedTheme } = useTheme()
  return (
    <Toaster
      position="top-right"
      theme={resolvedTheme}
      richColors
      toastOptions={{
        className: "text-sm",
      }}
    />
  )
}

// Narrate the splash from here on. This MUST come before the startup gate below, not
// inside it: the gate only opens once the engine is up, so a listener attached after it
// would have missed every intermediate stage and could only ever see the final one —
// leaving the splash stuck on its hardcoded first line for the entire boot, and the
// stage texts unreachable (discussions/038).
beginBootTracking()

// Native ownership is checked before credential or port IPC and before mounting
// any business provider. A blocked startup renders only the diagnostic screen;
// browser fixtures explicitly opt into their existing standalone test context.
openStartupGate().then((status) => {
  const root = ReactDOM.createRoot(document.getElementById("root")!)
  if (status.state === "blocked") {
    root.render(<StartupBlocked status={status} />)
    dismissSplashWhenReady()
    return
  }
  const recovery = status.openCodeRecovery
  const profile = recovery ? { connection: recovery.connection, needsCredentials: false } : status.openCodeProfile
  root.render(
    <React.StrictMode>
      <ConfigProvider initialOpenCodeProfile={profile}>
        <ThemeProvider>
          <I18nProvider>
            {recovery ? (
              <main className="min-h-screen overflow-auto bg-[var(--color-bg)] p-6 pt-12 text-[var(--color-fg)]">
                <section className="mx-auto max-w-xl rounded-xl border border-[var(--color-border)] p-6">
                  <OpenCodeConnectionSettings recovery={recovery.reason} onSaved={() => window.location.reload()} />
                </section>
              </main>
            ) : (
              <WorkspaceProvider>
                <SSEProvider>
                  <AgentProvider>
                    <ModelProvider>
                      {/* The composer draft must outlive RouterProvider navigation. */}
                      <DraftProvider>
                        <RouterProvider router={router} />
                      </DraftProvider>
                    </ModelProvider>
                  </AgentProvider>
                </SSEProvider>
              </WorkspaceProvider>
            )}
            <ThemedToaster />
          </I18nProvider>
        </ThemeProvider>
      </ConfigProvider>
    </React.StrictMode>
  )

  dismissSplashWhenReady()
})
