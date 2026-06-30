import { useCallback, useRef, useState } from "react"
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

interface WorkspaceShellProps {
  navigation: ReactNode
  centerPanel: ReactNode
  leftPanel?: ReactNode
  rightPanel?: ReactNode
  topBanner?: ReactNode
  showLeftPanel?: boolean
  showRightPanel?: boolean
  initialLeftWidth?: number
  minLeftWidth?: number
  maxLeftWidth?: number
  initialRightWidth?: number
  minRightWidth?: number
  maxRightWidthRatio?: number
  className?: string
}

export function WorkspaceShell({
  navigation,
  centerPanel,
  leftPanel,
  rightPanel,
  topBanner,
  showLeftPanel = Boolean(leftPanel),
  showRightPanel = Boolean(rightPanel),
  initialLeftWidth = 220,
  minLeftWidth = 150,
  maxLeftWidth = 400,
  initialRightWidth = 400,
  minRightWidth = 250,
  maxRightWidthRatio = 0.5,
  className,
}: WorkspaceShellProps) {
  const [leftWidth, setLeftWidth] = useState(initialLeftWidth)
  const [rightWidth, setRightWidth] = useState(initialRightWidth)
  const isDraggingLeft = useRef(false)
  const isDraggingRight = useRef(false)
  const containerRef = useRef<HTMLDivElement>(null)

  const startDrag = useCallback(
    (side: "left" | "right") => (event: React.MouseEvent) => {
      event.preventDefault()
      if (side === "left") {
        isDraggingLeft.current = true
      } else {
        isDraggingRight.current = true
      }
      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
      document.body.dataset.panelResizing = "true"

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!containerRef.current) return
        const rect = containerRef.current.getBoundingClientRect()

        if (isDraggingLeft.current) {
          const width = moveEvent.clientX - rect.left
          setLeftWidth(Math.max(minLeftWidth, Math.min(maxLeftWidth, width)))
        }
        if (isDraggingRight.current) {
          const width = rect.right - moveEvent.clientX
          setRightWidth(
            Math.max(minRightWidth, Math.min(rect.width * maxRightWidthRatio, width)),
          )
        }
      }

      const handleMouseUp = () => {
        isDraggingLeft.current = false
        isDraggingRight.current = false
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
        delete document.body.dataset.panelResizing
        document.removeEventListener("mousemove", handleMouseMove)
        document.removeEventListener("mouseup", handleMouseUp)
      }

      document.addEventListener("mousemove", handleMouseMove)
      document.addEventListener("mouseup", handleMouseUp)
    },
    [maxLeftWidth, maxRightWidthRatio, minLeftWidth, minRightWidth],
  )

  return (
    <div className={cn("flex h-full flex-col bg-background text-foreground", className)}>
      {topBanner}
      <div className="flex min-h-0 flex-1">
        {navigation}
        <div ref={containerRef} className="relative flex min-w-0 flex-1 overflow-hidden">
          {showLeftPanel && leftPanel ? (
            <>
              <div
                className="flex shrink-0 flex-col overflow-hidden border-r"
                style={{ width: leftWidth }}
              >
                {leftPanel}
              </div>
              <ResizeHandle onMouseDown={startDrag("left")} />
            </>
          ) : null}

          <div className="min-w-0 flex-1 overflow-hidden">{centerPanel}</div>

          {showRightPanel && rightPanel ? (
            <>
              <ResizeHandle onMouseDown={startDrag("right")} />
              <div
                className="flex shrink-0 flex-col overflow-hidden border-l"
                style={{ width: rightWidth }}
              >
                {rightPanel}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function ResizeHandle({
  onMouseDown,
}: {
  onMouseDown: (event: React.MouseEvent) => void
}) {
  return (
    <div
      className="w-1.5 shrink-0 cursor-col-resize bg-border/40 transition-colors hover:bg-primary/30 active:bg-primary/40"
      onMouseDown={onMouseDown}
    />
  )
}
