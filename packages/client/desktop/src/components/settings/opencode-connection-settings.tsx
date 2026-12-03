import { useEffect, useState, useSyncExternalStore } from "react"
import { CheckCircle2, Loader2, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AUTO_API_BASE_URL, isAutoApiBaseUrl, resolveApiBaseUrl } from "@/lib/config"
import { useConfig } from "@/lib/config-context"
import { isNativeDesktop } from "@/lib/desktop-runtime"
import { useI18n } from "@/lib/i18n-context"
import { connectionForOpenCodeTest, type OpenCodeRecovery } from "@/lib/opencode-profile"
import { sidecarPorts, sidecarPortsVersion, subscribeSidecarPorts } from "@/lib/sidecar-ports"
import { cn } from "@/lib/utils"

export function OpenCodeConnectionSettings({ recovery, onSaved }: {
  recovery?: OpenCodeRecovery["reason"]
  onSaved?: () => void
} = {}) {
  const { config, saveOpenCodeConnection, openCodeNeedsCredentials } = useConfig()
  const { t } = useI18n()
  const [formData, setFormData] = useState(config)
  const [testingConnection, setTestingConnection] = useState(false)
  const [saving, setSaving] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<"idle" | "success" | "error">("idle")
  const [connectionMessage, setConnectionMessage] = useState("")

  useEffect(() => {
    setFormData(config)
  }, [config])

  // In auto mode the port is picked per launch, so the field shows where opencode
  // actually landed and is not editable. (Dev still routes through the Vite proxy —
  // `resolveApiBaseUrl` returns "" there — but the port shown is the real one.)
  // Subscribe rather than read once: a sidecar that loses a bind race moves, and a
  // read-only field showing a port nobody is listening on is worse than no field.
  useSyncExternalStore(subscribeSidecarPorts, sidecarPortsVersion)
  const autoApiBaseUrl = isAutoApiBaseUrl(formData.apiBaseUrl)
  const displayApiBaseUrl = `http://localhost:${sidecarPorts().opencode}`

  const native = isNativeDesktop()
  const handleSave = async () => {
    setSaving(true)
    setConnectionStatus("idle")
    try {
      await saveOpenCodeConnection(formData)
      onSaved?.()
    } catch (error) {
      setConnectionStatus("error")
      setConnectionMessage(typeof error === "string" ? error : error instanceof Error ? error.message : t("common.error"))
    } finally {
      setSaving(false)
    }
  }

  const handleTestConnection = async () => {
    setTestingConnection(true)
    setConnectionStatus("idle")
    try {
      const connection = native ? connectionForOpenCodeTest(formData) : formData
      const url = `${resolveApiBaseUrl(connection.apiBaseUrl)}/global/health`
      const response = await fetch(url, {
        method: "GET",
        headers: connection.apiPassword ? {
          Authorization: `Basic ${btoa(`${connection.apiUsername || "opencode"}:${connection.apiPassword}`)}`,
        } : {},
      })
      if (response.ok) {
        setConnectionStatus("success")
        setConnectionMessage(t("connection.success"))
      } else {
        setConnectionStatus("error")
        setConnectionMessage(`${t("connection.failed")}: ${response.status}`)
      }
    } catch (error) {
      setConnectionStatus("error")
      setConnectionMessage(`${t("connection.failed")}: ${error instanceof Error ? error.message : t("common.error")}`)
    } finally {
      setTestingConnection(false)
    }
  }

  return (
    <div className="space-y-6">
      {recovery
        ? <h1 className="text-lg font-semibold text-[var(--color-fg)]">{t("connection.recovery.title")}</h1>
        : <h2 className="text-lg font-semibold text-[var(--color-fg)]">{t("settingsPage.capabilities.title")}</h2>}

      <div className="space-y-4">
        {recovery && (
          <p role="status" className="text-sm text-[var(--color-fg-muted)]">{t(`connection.recovery.${recovery}`)}</p>
        )}
        {openCodeNeedsCredentials && (
          <p role="status" className="text-sm text-[var(--color-fg-muted)]">{t("connection.reenterCredentials")}</p>
        )}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="opencode-address" className="text-sm font-medium text-[var(--color-fg)]">{t("connection.apiBaseUrl")}</label>
            {native && (
              <Button variant="ghost" size="sm" disabled={saving || testingConnection} onClick={() => {
                setConnectionStatus("idle")
                setFormData((prev) => ({
                  ...prev, apiBaseUrl: autoApiBaseUrl ? "" : AUTO_API_BASE_URL, apiUsername: "", apiPassword: "",
                }))
              }}>
                {t(autoApiBaseUrl ? "connection.useCustom" : "connection.useManaged")}
              </Button>
            )}
          </div>
          <input
            id="opencode-address"
            type="text"
            value={autoApiBaseUrl ? displayApiBaseUrl : formData.apiBaseUrl}
            onChange={(e) => setFormData({ ...formData, apiBaseUrl: e.target.value })}
            placeholder={t("connection.apiBaseUrl.placeholder")}
            readOnly={autoApiBaseUrl}
            aria-readonly={autoApiBaseUrl}
            className={`w-full rounded-md border border-[var(--color-border)] px-3 py-2 text-sm text-[var(--color-fg)] placeholder:text-[var(--color-fg-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)] ${
              autoApiBaseUrl ? "cursor-default bg-[var(--color-bg-subtle)]" : "bg-[var(--color-bg)]"
            }`}
          />
          <p className="text-xs text-[var(--color-fg-muted)]">
            {autoApiBaseUrl ? t("connection.apiBaseUrl.auto") : t("connection.apiBaseUrl.description")}
          </p>
        </div>

        {(!native || !autoApiBaseUrl) && (
          <div className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="opencode-username" className="text-sm font-medium text-[var(--color-fg)]">{t("connection.username")}</label>
              <input
                id="opencode-username"
                type="text"
                value={formData.apiUsername || ""}
                onChange={(e) => setFormData({ ...formData, apiUsername: e.target.value })}
                placeholder={t("connection.username.placeholder")}
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-fg)] placeholder:text-[var(--color-fg-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)]"
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="opencode-password" className="text-sm font-medium text-[var(--color-fg)]">{t("connection.password")}</label>
              <input
                id="opencode-password"
                type="password"
                value={formData.apiPassword}
                onChange={(e) => setFormData({ ...formData, apiPassword: e.target.value })}
                placeholder={t("connection.password.placeholder")}
                className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm text-[var(--color-fg)] placeholder:text-[var(--color-fg-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)]"
              />
            </div>
          </div>
        )}

        <div className="flex gap-2">
          <Button variant="outline" onClick={handleTestConnection} disabled={testingConnection || saving}>
            {testingConnection && <Loader2 className="mr-2 size-4 animate-spin" />}
            {testingConnection ? t("connection.testing") : t("connection.testConnection")}
          </Button>
          <Button onClick={handleSave} disabled={saving || testingConnection}>{t(recovery ? "connection.recovery.save" : "button.save")}</Button>
        </div>

        {connectionStatus !== "idle" && (
          <div
            role={connectionStatus === "error" ? "alert" : "status"}
            className={cn(
              "flex items-center gap-2 rounded-md p-3 text-sm",
              connectionStatus === "success"
                ? "bg-green-500/10 text-green-600 dark:text-green-400"
                : "bg-red-500/10 text-red-600 dark:text-red-400"
            )}
          >
            {connectionStatus === "success" ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
            <span>{connectionMessage}</span>
          </div>
        )}
      </div>
    </div>
  )
}
