import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from "react"
import { invoke } from "@tauri-apps/api/core"
import { AppConfig, ConfigStorage, DEFAULT_CONFIG, isAutoApiBaseUrl } from "./config"
import { saveDesktopOpenCodeProfile, type DesktopOpenCodeProfile, type OpenCodeConnection } from "./opencode-profile"

interface ConfigContextValue {
  config: AppConfig
  updateConfig: (config: Partial<AppConfig>) => void
  saveOpenCodeConnection: (connection: OpenCodeConnection) => Promise<void>
  openCodeNeedsCredentials: boolean
  resetConfig: () => Promise<void>
}

const ConfigContext = createContext<ConfigContextValue | null>(null)

interface SidecarCredentials {
  username: string
  password: string
}

export function ConfigProvider({ children, initialOpenCodeProfile }: {
  children: ReactNode
  initialOpenCodeProfile?: DesktopOpenCodeProfile
}) {
  const native = initialOpenCodeProfile !== undefined
  const [config, setConfig] = useState<AppConfig>(() => ({ ...ConfigStorage.load(), ...initialOpenCodeProfile?.connection }))
  const [openCodeNeedsCredentials, setOpenCodeNeedsCredentials] = useState(initialOpenCodeProfile?.needsCredentials ?? false)

  // Browser fixtures may provide IPC stand-ins. Native credentials and the
  // OpenCode profile have already been resolved before the first render.
  useEffect(() => {
    if (native || !isAutoApiBaseUrl(config.apiBaseUrl)) return
    // Migrate existing dev users with the old hardcoded "test123" creds in localStorage.
    const isLegacyDefault =
      config.apiPassword === "test123" && config.apiUsername === "opencode"
    if (config.apiPassword && config.apiUsername && !isLegacyDefault) return

    let cancelled = false
    invoke<SidecarCredentials>("get_sidecar_credentials")
      .then(creds => {
        if (cancelled) return
        setConfig(prev => {
          if (!isAutoApiBaseUrl(prev.apiBaseUrl)) return prev
          const next = {
            ...prev,
            apiPassword: creds.password,
            apiUsername: creds.username,
          }
          ConfigStorage.save(next)
          return next
        })
      })
      .catch(err => {
        if (!cancelled) console.error("Failed to load sidecar credentials:", err)
      })
    return () => { cancelled = true }
  }, [native, config.apiBaseUrl, config.apiPassword, config.apiUsername])

  const updateConfig = useCallback((updates: Partial<AppConfig>) => {
    setConfig(prev => {
      const newConfig = { ...prev, ...updates }
      const legacy = openCodeNeedsCredentials ? ConfigStorage.load() : undefined
      ConfigStorage.save(
        legacy ? { ...newConfig, apiBaseUrl: legacy.apiBaseUrl, apiUsername: legacy.apiUsername, apiPassword: legacy.apiPassword } : newConfig,
        !native || openCodeNeedsCredentials,
      )
      return newConfig
    })
  }, [native, openCodeNeedsCredentials])

  const saveOpenCodeConnection = useCallback(async (connection: OpenCodeConnection) => {
    const saved = native ? await saveDesktopOpenCodeProfile(connection) : connection
    setOpenCodeNeedsCredentials(false)
    setConfig(prev => {
      const next = { ...prev, ...saved }
      ConfigStorage.save(next, !native)
      return next
    })
  }, [native])

  const resetConfig = useCallback(async () => {
    const connection = native ? await saveDesktopOpenCodeProfile(DEFAULT_CONFIG) : DEFAULT_CONFIG
    setOpenCodeNeedsCredentials(false)
    setConfig({ ...DEFAULT_CONFIG, ...connection })
    ConfigStorage.reset()
  }, [native])

  return (
    <ConfigContext.Provider value={{ config, updateConfig, openCodeNeedsCredentials, saveOpenCodeConnection, resetConfig }}>
      {children}
    </ConfigContext.Provider>
  )
}

export function useConfig() {
  const context = useContext(ConfigContext)
  if (!context) {
    throw new Error("useConfig must be used within ConfigProvider")
  }
  return context
}
