import { cn } from "@/lib/utils"

export interface SidebarTabItem {
  id: string
  label: string
  count?: number
}

interface SidebarTabsProps {
  items: SidebarTabItem[]
  value: string
  onValueChange: (value: string) => void
  className?: string
}

export function SidebarTabs({
  items,
  value,
  onValueChange,
  className,
}: SidebarTabsProps) {
  return (
    <div className={cn("flex shrink-0 border-b", className)}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => onValueChange(item.id)}
          className={cn(
            "flex min-w-0 flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors",
            value === item.id
              ? "border-b-2 border-primary text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span className="truncate">{item.label}</span>
          {item.count !== undefined ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
              {item.count}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  )
}
