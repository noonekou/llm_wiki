import { useState, useRef, useEffect, useCallback } from "react"
import { MessageSquare, X, Minus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ChatPanel } from "./chat-panel"
import { cn } from "@/lib/utils"

export function FloatingChat() {
  const [open, setOpen] = useState(false)
  const [minimized, setMinimized] = useState(false)

  // Width / height are draggable
  const [size, setSize] = useState({ w: 560, h: 520 })
  const isDragging = useRef(false)
  const dragEdge = useRef<"se" | null>(null)
  const dragStart = useRef({ x: 0, y: 0, w: 0, h: 0 })

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isDragging.current = true
    dragEdge.current = "se"
    dragStart.current = { x: e.clientX, y: e.clientY, w: size.w, h: size.h }

    const onMove = (mv: MouseEvent) => {
      if (!isDragging.current) return
      const dw = mv.clientX - dragStart.current.x
      const dh = mv.clientY - dragStart.current.y
      setSize({
        w: Math.max(360, dragStart.current.w + dw),
        h: Math.max(300, dragStart.current.h + dh),
      })
    }
    const onUp = () => {
      isDragging.current = false
      document.removeEventListener("mousemove", onMove)
      document.removeEventListener("mouseup", onUp)
    }
    document.addEventListener("mousemove", onMove)
    document.addEventListener("mouseup", onUp)
  }, [size])

  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) setOpen(false)
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [open])

  return (
    <>
      {/* Floating panel */}
      {open && (
        <div
          className={cn(
            "fixed bottom-16 right-4 z-50 flex flex-col rounded-xl border bg-background shadow-2xl ring-1 ring-border/50 transition-all duration-200",
            minimized ? "h-12 overflow-hidden" : "",
          )}
          style={minimized ? { width: size.w } : { width: size.w, height: size.h }}
        >
          {/* Title bar */}
          <div className="flex h-10 flex-shrink-0 items-center justify-between border-b px-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
              Chat
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setMinimized((v) => !v)}
              >
                <Minus className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setOpen(false)}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          {/* Chat content */}
          {!minimized && (
            <div className="min-h-0 flex-1 overflow-hidden">
              <ChatPanel />
            </div>
          )}

          {/* SE resize handle */}
          {!minimized && (
            <div
              className="absolute bottom-0 right-0 h-4 w-4 cursor-se-resize"
              onMouseDown={startResize}
            />
          )}
        </div>
      )}

      {/* Trigger button */}
      <button
        className={cn(
          "fixed bottom-4 right-4 z-50 flex h-10 w-10 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-all hover:scale-105 hover:shadow-xl active:scale-95",
          open && "rotate-90 opacity-80",
        )}
        onClick={() => {
          if (open) {
            setOpen(false)
          } else {
            setOpen(true)
            setMinimized(false)
          }
        }}
        title="Chat"
      >
        <MessageSquare className="h-5 w-5" />
      </button>
    </>
  )
}
