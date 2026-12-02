import { useState, useEffect, useMemo } from "react"
import { ChevronDown, Check, Cpu, Loader2, Search } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useApi } from "@/lib/use-api"
import { useI18n } from "@/lib/i18n-context"
import { cn } from "@/lib/utils"
import { OPENCODE_ZEN_PROVIDER_ID, isFreeZenModel } from "@/lib/free-model"
import type { ApiClient, Provider, ProviderModel } from "@agent/api-client"

interface ModelSelectorProps {
  currentModel: string
  onModelChange: (model: string) => void
  onOpenModelDialog?: () => void
  className?: string
  /** Native tooltip on the trigger — used to explain the model's scope (018). */
  title?: string
  /** Omit for the chat client's workspace. Null disables selection until a workspace is valid. */
  workspace?: string | null
}

interface FlatModel {
  id: string // "provider/model"
  name: string
  providerName: string
  /** Free experimental OpenCode Zen model (ADR-057) — badged in the list. */
  isFree?: boolean
}

interface CachedModels {
  models: FlatModel[]
  timestamp: number
}

// Cache the /provider list by client (profile, credentials, and default workspace) and override.
const CACHE_TTL = 5 * 60 * 1000
let modelCache = new WeakMap<ApiClient, Map<string | undefined, CachedModels>>()

function flattenProviders(providers: Provider[]): FlatModel[] {
  const flat: FlatModel[] = []
  for (const provider of providers) {
    if (provider.connected.length === 0) continue
    for (const modelId of provider.connected) {
      const modelInfo = provider.models.find((m: ProviderModel) => m.id === modelId)
      flat.push({
        id: `${provider.id}/${modelId}`,
        name: modelInfo?.name || modelId,
        providerName: provider.name,
        isFree: provider.id === OPENCODE_ZEN_PROVIDER_ID && isFreeZenModel(modelInfo),
      })
    }
  }
  return flat
}

export function clearModelCache() {
  modelCache = new WeakMap()
}

export function ModelSelector({ currentModel, onModelChange, onOpenModelDialog, className, title, workspace }: ModelSelectorProps) {
  const [open, setOpen] = useState(false)
  const api = useApi()
  const [loaded, setLoaded] = useState<{ api: ApiClient; workspace: string | undefined; models: FlatModel[] }>()
  const [search, setSearch] = useState("")
  const { t } = useI18n()
  const cached = workspace === null ? undefined : modelCache.get(api)?.get(workspace)
  const models = cached?.models ?? (loaded?.api === api && loaded.workspace === workspace ? loaded.models : undefined)
  const enabled = workspace !== null

  // On popover open: reset search, load from cache, refresh if stale
  useEffect(() => {
    if (!open || workspace === null) return
    setSearch("")
    const cache = modelCache
    const cached = cache.get(api)?.get(workspace)
    if (cached && Date.now() - cached.timestamp <= CACHE_TTL) return

    let cancelled = false
    const providers = workspace === undefined ? api.getProviders() : api.getProviders(workspace)
    providers
      .then((providers) => {
        if (cancelled || cache !== modelCache) return
        const models = flattenProviders(providers)
        const entries = cache.get(api) ?? new Map<string | undefined, CachedModels>()
        entries.set(workspace, { models, timestamp: Date.now() })
        cache.set(api, entries)
        setLoaded({ api, workspace, models })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ api, workspace, models: [] })
      })
    return () => { cancelled = true }
  }, [open, api, workspace])

  const filteredModels = useMemo(() => {
    if (!models) return []
    if (!search) return models
    const q = search.toLowerCase()
    return models.filter(
      (m) => m.name.toLowerCase().includes(q) || m.providerName.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
    )
  }, [models, search])

  const currentLabel = currentModel
    ? currentModel.split("/").pop() || currentModel
    : t("model.noModel")

  return (
    <Popover open={open && enabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={title}
          disabled={!enabled}
          className={cn(
            "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs text-[var(--color-fg-muted)] transition-colors hover:bg-[var(--color-accent)] hover:text-[var(--color-fg)] disabled:pointer-events-none disabled:opacity-50",
            className
          )}
        >
          <Cpu className="size-3" />
          <span className="max-w-[120px] truncate">{currentLabel}</span>
          <ChevronDown className="size-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-72 p-0">
        {/* Search */}
        <div className="border-b border-[var(--color-border)] px-2 py-2">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 size-3 -translate-y-1/2 text-[var(--color-fg-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("model.searchPlaceholder")}
              className="w-full rounded-md border border-[var(--color-border)] bg-transparent py-1.5 pl-7 pr-2 text-xs text-[var(--color-fg)] placeholder:text-[var(--color-fg-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--color-brand)]"
              autoFocus
            />
          </div>
        </div>
        <div className="max-h-60 overflow-y-auto scrollbar-soft">
          {!models ? (
            <div className="flex items-center justify-center py-4">
              <Loader2 className="size-4 animate-spin text-[var(--color-fg-muted)]" />
            </div>
          ) : filteredModels.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-[var(--color-fg-muted)]">
              {t("model.noModels")}
            </div>
          ) : (
            filteredModels.map((model) => (
              <button
                key={model.id}
                type="button"
                onClick={() => {
                  onModelChange(model.id)
                  setOpen(false)
                }}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--color-accent)]",
                  currentModel === model.id && "bg-[var(--color-accent)]"
                )}
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium text-[var(--color-fg)]">{model.name}</span>
                    {model.isFree && (
                      <span className="shrink-0 rounded-sm bg-[var(--color-brand)]/15 px-1 py-0.5 text-[10px] font-medium leading-none text-[var(--color-brand)]">
                        {t("freeTrial.free")}
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[var(--color-fg-muted)]">{model.providerName}</div>
                </div>
                {currentModel === model.id && (
                  <Check className="size-3 shrink-0 text-[var(--color-brand)]" />
                )}
              </button>
            ))
          )}
        </div>
        {onOpenModelDialog && (
          <div className="border-t border-[var(--color-border)] p-2">
            <button
              type="button"
              onClick={() => {
                onOpenModelDialog()
                setOpen(false)
              }}
              className="w-full rounded-md px-3 py-1.5 text-xs text-[var(--color-brand)] transition-colors hover:bg-[var(--color-accent)]"
            >
              {t("model.manage")}
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
