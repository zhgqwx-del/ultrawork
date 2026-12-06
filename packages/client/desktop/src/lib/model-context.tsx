import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react"
import { toast } from "sonner"
import { useApi } from "./use-api"
import { useI18n } from "./i18n-context"
import type { OpenCodeConfig, Provider } from "@agent/api-client"
import { orderedFreeCandidates, shouldOfferFreeTrial, nextFreeCandidate, isFreeZenModel, isZenModelId } from "./free-model"
import { enableFreeTrial as runEnableFreeTrial, revokeFreeTrial as runRevokeFreeTrial } from "./free-trial"
import { makeFreeTrialDeps, getConsent } from "./free-trial-store"
import { FreeTrialConsentDialog } from "@/components/chat/free-trial-consent-dialog"

interface ModelContextValue {
  currentModel: string
  /** Latest selection for post-consent sends whose retry closure predates the state update. */
  getCurrentModel: () => string
  setModel: (model: string) => Promise<void>
  /** Whether the user has opted into the free OpenCode Zen trial default (ADR-057). */
  freeTrialConsent: boolean
  /** Revoke the free trial (settings toggle). Clears the seeded default with protection. */
  revokeFreeTrial: () => Promise<void>
  /**
   * Pre-dispatch gate: call at the TOP of every send path. When the only usable models are free
   * Zen models and the user hasn't opted in, this opens the consent card and returns `true`
   * (the caller MUST abort its send — dispatching would let the server silently route the user's
   * code to a free model without consent). Otherwise returns `false` and the caller proceeds.
   * On consent it seeds a model and invokes `retry` to resume the original send.
   */
  maybeOfferFreeTrial: (retry: () => void) => Promise<boolean>
  /**
   * Choose a free candidate for this request, without changing the global selection or consent.
   * The failed model and attempt history belong to the caller's turn, not whichever conversation
   * most recently changed the global model. Returns null if the trial is inactive/exhausted.
   */
  advanceFreeTrialModel: (failedModel: string, attemptedModels?: readonly string[]) => Promise<string | null>
}

const ModelContext = createContext<ModelContextValue | undefined>(undefined)

export function ModelProvider({ children }: { children: React.ReactNode }) {
  const api = useApi()
  const { t } = useI18n()
  const [selection, setSelection] = useState(() => ({ api, model: "" }))
  const currentModel = selection.api === api ? selection.model : ""
  const [freeTrialConsent, setFreeTrialConsent] = useState(false)
  const [cardOpen, setCardOpen] = useState(false)
  const [enabling, setEnabling] = useState(false)
  // The send to resume once the user consents (captured by maybeOfferFreeTrial).
  const pendingRetryRef = useRef<(() => void) | null>(null)
  // Live mirrors of consent + model. The post-consent auto-retry (handleEnable → retry) runs a
  // closure captured from the render BEFORE enable, so a state-based gate would still see the old
  // "" / false and re-open the card. handleEnable updates these refs synchronously before calling
  // retry, so maybeOfferFreeTrial (reading refs) sees the just-seeded model and lets the send through.
  const currentModelRef = useRef(currentModel)
  currentModelRef.current = currentModel
  const freeTrialConsentRef = useRef(freeTrialConsent)
  freeTrialConsentRef.current = freeTrialConsent
  // Keep the provenance of known free models when a catalog refresh removes a failed model.
  const knownFreeModelsRef = useRef(new Set<string>())
  const apiRef = useRef(api)
  apiRef.current = api
  const selectionRevision = useRef(0)

  const updateModel = useCallback((source: typeof api, model: string) => {
    if (apiRef.current !== source) return false
    selectionRevision.current++
    currentModelRef.current = model
    setSelection({ api: source, model })
    return true
  }, [])

  // Load current model + consent state from persisted config on mount.
  useEffect(() => {
    let cancelled = false
    const revision = selectionRevision.current
    api.getConfig()
      .then((cfg: OpenCodeConfig) => {
        if (!cancelled && selectionRevision.current === revision) updateModel(api, cfg.model ?? "")
      })
      .catch(() => { /* ignore — server may not be ready */ })
    getConsent()
      .then((c) => {
        if (cancelled) return
        if (c.consented && c.seededModel && isZenModelId(c.seededModel)) knownFreeModelsRef.current.add(c.seededModel)
        setFreeTrialConsent(c.consented)
      })
      .catch(() => { /* stub host / missing command → treat as not consented */ })
    return () => { cancelled = true }
  }, [api, updateModel])

  const getCurrentModel = useCallback(() => currentModelRef.current, [])

  const setModel = useCallback(async (model: string) => {
    try {
      await api.patchConfig({ model })
      if (updateModel(api, model)) toast.success(t("model.switchSuccess"))
    } catch {
      toast.error(t("error.switchModel"))
    }
  }, [api, t, updateModel])

  const revokeFreeTrial = useCallback(async () => {
    try {
      await runRevokeFreeTrial(makeFreeTrialDeps(api))
      freeTrialConsentRef.current = false
      setFreeTrialConsent(false)
      // Reflect the cleared default in the selector (server default-resolution takes over).
      const cfg = await api.getConfig().catch(() => ({}) as OpenCodeConfig)
      updateModel(api, cfg.model ?? "")
    } catch {
      toast.error(t("error.switchModel"))
    }
  }, [api, t, updateModel])

  const maybeOfferFreeTrial = useCallback(async (retry: () => void): Promise<boolean> => {
    // Read refs, not captured state: the post-consent retry re-enters this from a stale closure,
    // and the refs reflect the just-seeded model/consent so we correctly let that send through.
    if (currentModelRef.current) return false
    if (freeTrialConsentRef.current) return false
    let providers: Provider[]
    try {
      providers = await api.getProviders()
    } catch {
      // Can't tell — don't block the send; let the existing path surface any error.
      return false
    }
    if (!shouldOfferFreeTrial(providers, currentModelRef.current, freeTrialConsentRef.current)) return false
    pendingRetryRef.current = retry
    setCardOpen(true)
    return true
  }, [api])

  const handleEnable = useCallback(async () => {
    setEnabling(true)
    try {
      const providers = await api.getProviders()
      const candidates = orderedFreeCandidates(providers)
      for (const candidate of candidates) knownFreeModelsRef.current.add(`${candidate.providerID}/${candidate.modelID}`)
      if (candidates.length === 0) {
        // No usable free model (channel closed / all stripped). Guide to key (P4 stub).
        toast.error(t("freeTrial.unavailable"))
        pendingRetryRef.current = null
        setCardOpen(false)
        return
      }
      const seeded = await runEnableFreeTrial(makeFreeTrialDeps(api), candidates[0])
      // Update the refs SYNCHRONOUSLY (before retry) so the stale retry closure's gate re-entry
      // sees the seeded model / consent and lets the send through instead of re-opening the card.
      const sameWorkspace = updateModel(api, seeded)
      freeTrialConsentRef.current = true
      setFreeTrialConsent(true)
      setCardOpen(false)
      // Resume the send that triggered the card. Empty-model dispatch now resolves to the
      // seeded default server-side, so a stale captured closure is still correct.
      const retry = pendingRetryRef.current
      pendingRetryRef.current = null
      if (sameWorkspace) retry?.()
    } catch {
      toast.error(t("freeTrial.unavailable"))
      pendingRetryRef.current = null
      setCardOpen(false)
    } finally {
      setEnabling(false)
    }
  }, [api, t, updateModel])

  const advanceFreeTrialModel = useCallback(async (
    failedModel: string,
    attemptedModels: readonly string[] = [],
  ): Promise<string | null> => {
    if (!freeTrialConsentRef.current || !isZenModelId(failedModel)) return null
    try {
      const providers = await api.getProviders()
      if (!freeTrialConsentRef.current) return null
      const zen = providers.find((provider) => provider.id === "opencode")
      const failed = zen?.models.find((model) => `opencode/${model.id}` === failedModel)
      // A model whose current price is paid must never trigger a silent switch to the free tier.
      if (failed && !isFreeZenModel(failed)) return null
      for (const model of zen?.models ?? []) {
        if (isFreeZenModel(model)) knownFreeModelsRef.current.add(`opencode/${model.id}`)
      }
      if (!knownFreeModelsRef.current.has(failedModel)) return null
      const next = nextFreeCandidate(providers, failedModel, attemptedModels)
      return next ? `${next.providerID}/${next.modelID}` : null
    } catch {
      return null
    }
  }, [api])

  const handleUseOwnKey = useCallback(() => {
    pendingRetryRef.current = null
    setCardOpen(false)
    // Take the user to Settings → Models to add their own provider (composer text is preserved).
    // Dynamic import of the router singleton: ModelProvider sits ABOVE RouterProvider, so
    // useNavigate isn't available here, and a static `@/router` import would create a cycle
    // (router → pages → useModel). By click time the router module is already loaded.
    void import("@/router").then(({ router }) => {
      void router.navigate("/settings", { state: { section: "models" } })
    })
  }, [])

  const value = useMemo(() => ({
    currentModel, getCurrentModel, setModel, freeTrialConsent, revokeFreeTrial, maybeOfferFreeTrial, advanceFreeTrialModel,
  }), [currentModel, getCurrentModel, setModel, freeTrialConsent, revokeFreeTrial, maybeOfferFreeTrial, advanceFreeTrialModel])

  return (
    <ModelContext.Provider value={value}>
      {children}
      <FreeTrialConsentDialog
        open={cardOpen}
        onOpenChange={(o) => { if (!o) { pendingRetryRef.current = null; setCardOpen(false) } }}
        onEnable={handleEnable}
        onUseOwnKey={handleUseOwnKey}
        busy={enabling}
      />
    </ModelContext.Provider>
  )
}

export function useModel() {
  const context = useContext(ModelContext)
  if (!context) {
    throw new Error("useModel must be used within ModelProvider")
  }
  return context
}

/**
 * Like {@link useModel} but returns `undefined` instead of throwing when there is no
 * `ModelProvider` above. Used by hooks (e.g. use-session-messages) that must remain renderable in
 * isolation (unit tests) where wiring the full provider tree would be disproportionate — they just
 * skip free-trial handling when the context is absent.
 */
export function useModelOptional() {
  return useContext(ModelContext)
}
