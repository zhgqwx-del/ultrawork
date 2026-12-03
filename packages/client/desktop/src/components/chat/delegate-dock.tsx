// Child agents can ask for input while the leader is blocked on a delegate call.
// The owning Session keeps the rows and pending requests as the dock moves (ADR-048).

import { Bot, Loader2, ShieldQuestion } from "lucide-react"
import { QuestionDock } from "@/components/chat/question-dock"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n-context"
import type { DelegateRows } from "@/lib/use-delegate-rows"

export function DelegateDock({ rows }: { rows: DelegateRows }) {
  const { t } = useI18n()
  const { active, permissions, questions, reply, replyQuestion } = rows

  if (active.length === 0 && permissions.length === 0 && questions.length === 0) return null

  return (
    <div className="w-full max-w-[860px] px-4 pt-2">
      <div className="flex flex-col gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] px-3 py-2">
        {active.map((record) => (
          <div key={record.id} className="flex items-center gap-2 text-xs">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-500" />
            <Bot className="size-3.5 shrink-0 text-[var(--color-fg-muted)]" />
            <span className="shrink-0 font-medium text-[var(--color-fg)]">
              {t("delegate.dock.running")} → {record.agentId}
            </span>
            <span className="min-w-0 flex-1 truncate text-[var(--color-fg-muted)]">
              {record.task.split("\n")[0]}
            </span>
          </div>
        ))}
        {permissions.map((pending) => (
          <div
            key={`permission:${pending.delegateId}:${pending.sessionId}:${pending.request.id}`}
            className="flex flex-wrap items-center gap-2 rounded-md border border-amber-400/50 bg-amber-400/10 px-2 py-1.5"
          >
            <ShieldQuestion className="size-4 shrink-0 text-amber-500" />
            <div className="min-w-0 flex-[1_1_18rem] text-xs text-[var(--color-fg)]">
              {pending.request.permission}
              {pending.request.patterns?.length ? (
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono">{pending.request.patterns.join("\n")}</pre>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" onClick={() => void reply(pending, "once")}>
                {t("orchestration.perm.once")}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void reply(pending, "always")}>
                {t("orchestration.perm.always")}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void reply(pending, "reject")}>
                {t("orchestration.perm.reject")}
              </Button>
            </div>
          </div>
        ))}
        {questions.map((pending) => (
          <QuestionDock
            key={`question:${pending.delegateId}:${pending.sessionId}:${pending.request.id}`}
            request={pending.request}
            onReply={(answers) => void replyQuestion(pending, answers)}
            onReject={() => void replyQuestion(pending)}
          />
        ))}
      </div>
    </div>
  )
}
