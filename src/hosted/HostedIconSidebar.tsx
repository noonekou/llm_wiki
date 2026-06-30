import type { LucideIcon } from "lucide-react"
import { RefreshCcw } from "lucide-react"

import logoImg from "@/assets/logo.jpg"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

export interface HostedSidebarItem {
  id: string
  label: string
  icon: LucideIcon
  badge?: number
}

interface HostedIconSidebarProps {
  items: HostedSidebarItem[]
  activeId: string
  onSelect: (id: string) => void
  onRefresh?: () => void
  statusLabel?: string
  statusTone?: "ok" | "warn" | "error"
}

export function HostedIconSidebar({
  items,
  activeId,
  onSelect,
  onRefresh,
  statusLabel,
  statusTone = "ok",
}: HostedIconSidebarProps) {
  const statusClassName =
    statusTone === "ok"
      ? "bg-emerald-500"
      : statusTone === "warn"
        ? "bg-amber-400"
        : "bg-red-500"

  return (
    <TooltipProvider delay={250}>
      <div className="flex h-full w-12 flex-col items-center border-r bg-muted/50 py-2">
        <div className="mb-2 flex items-center justify-center">
          <img src={logoImg} alt="LLM Wiki" className="h-8 w-8 rounded-[22%]" />
        </div>

        <div className="flex flex-1 flex-col items-center gap-1">
          {items.map(({ id, icon: Icon, label, badge }) => (
            <Tooltip key={id}>
              <TooltipTrigger
                onClick={() => onSelect(id)}
                className={`relative flex h-10 w-10 items-center justify-center rounded-md transition-colors ${
                  activeId === id
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
                }`}
              >
                <Icon className="h-5 w-5" />
                {badge && badge > 0 ? (
                  <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </TooltipTrigger>
              <TooltipContent side="right">{label}</TooltipContent>
            </Tooltip>
          ))}
        </div>

        <div className="flex flex-col items-center gap-1 pb-1">
          {statusLabel ? (
            <Tooltip>
              <TooltipTrigger className="flex h-6 w-6 items-center justify-center">
                <span className={`h-2.5 w-2.5 rounded-full ${statusClassName}`} />
              </TooltipTrigger>
              <TooltipContent side="right">{statusLabel}</TooltipContent>
            </Tooltip>
          ) : null}
          {onRefresh ? (
            <Tooltip>
              <TooltipTrigger
                onClick={onRefresh}
                className="flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground"
              >
                <RefreshCcw className="h-5 w-5" />
              </TooltipTrigger>
              <TooltipContent side="right">Refresh current project</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>
    </TooltipProvider>
  )
}
