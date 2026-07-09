import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, Globe2, Loader2, MessageSquare, Minus, Plus, Send, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { hostedApi } from "@/hosted/api"
import type { ChatMessage, ConversationSummary } from "@/hosted/types"
import { useIsMobile } from "@/hooks/use-mobile"

interface HostedFloatingChatProps {
  projectId: string
  webSearchEnabled?: boolean
}

function formatTime(value: string): string {
  const d = new Date(value)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" })
}

/** Track visual viewport to stay above the iOS soft keyboard */
function useVisualViewportBottom(enabled: boolean): number {
  const [bottom, setBottom] = useState(64)
  useEffect(() => {
    if (!enabled) return
    const vv = typeof window !== "undefined" ? window.visualViewport : null
    if (!vv) return
    const update = () => {
      const keyboardH = window.innerHeight - vv.height - (vv.offsetTop ?? 0)
      // keep panel 8px above keyboard (or 64px above screen bottom when no keyboard)
      setBottom(Math.max(64, Math.round(keyboardH) + 8))
    }
    vv.addEventListener("resize", update)
    vv.addEventListener("scroll", update)
    update()
    return () => {
      vv.removeEventListener("resize", update)
      vv.removeEventListener("scroll", update)
    }
  }, [enabled])
  return bottom
}

export function HostedFloatingChat({ projectId, webSearchEnabled = false }: HostedFloatingChatProps) {
  const isMobile = useIsMobile()
  const panelBottom = useVisualViewportBottom(isMobile)

  const [open, setOpen] = useState(false)
  const [minimized, setMinimized] = useState(false)
  const [size, setSize] = useState({ w: 520, h: 500 })
  // mobile: which view is shown inside the panel
  const [mobileView, setMobileView] = useState<"sidebar" | "chat">("chat")

  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [activeConvId, setActiveConvId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState("")
  const [useWebSearch, setUseWebSearch] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isDragging = useRef(false)
  const dragStart = useRef({ x: 0, y: 0, w: 0, h: 0 })
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!open || !projectId) return
    hostedApi.listConversations(projectId)
      .then((res) => setConversations(res.conversations))
      .catch(() => {})
  }, [open, projectId])

  useEffect(() => {
    if (!activeConvId || !projectId) return
    hostedApi.listMessages(projectId, activeConvId)
      .then((res) => setMessages(res.messages))
      .catch(() => {})
  }, [activeConvId, projectId])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages, sending])

  const handleSend = useCallback(async () => {
    const text = input.trim()
    if (!text || sending) return
    setInput("")
    setSending(true)
    setError(null)
    try {
      const res = await hostedApi.sendChat(
        projectId, text, activeConvId ?? undefined, undefined,
        useWebSearch && webSearchEnabled ? true : undefined,
      )
      if (!activeConvId) {
        setActiveConvId(res.conversation.id)
        setConversations((prev) => [res.conversation, ...prev])
      } else {
        setConversations((prev) =>
          prev.map((c) => (c.id === res.conversation.id ? res.conversation : c)),
        )
      }
      setMessages((prev) => [...prev, res.userMessage, res.assistantMessage])
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送失败")
    } finally {
      setSending(false)
    }
  }, [input, sending, projectId, activeConvId, useWebSearch, webSearchEnabled])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      void handleSend()
    }
  }

  const handleNewChat = () => {
    setActiveConvId(null)
    setMessages([])
    setError(null)
    if (isMobile) setMobileView("chat")
    inputRef.current?.focus()
  }

  const handleSelectConv = (convId: string) => {
    setActiveConvId(convId)
    if (isMobile) setMobileView("chat")
  }

  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      isDragging.current = true
      dragStart.current = { x: e.clientX, y: e.clientY, w: size.w, h: size.h }
      const onMove = (mv: MouseEvent) => {
        if (!isDragging.current) return
        setSize({
          w: Math.max(360, dragStart.current.w + mv.clientX - dragStart.current.x),
          h: Math.max(300, dragStart.current.h + mv.clientY - dragStart.current.y),
        })
      }
      const onUp = () => {
        isDragging.current = false
        document.removeEventListener("mousemove", onMove)
        document.removeEventListener("mouseup", onUp)
      }
      document.addEventListener("mousemove", onMove)
      document.addEventListener("mouseup", onUp)
    },
    [size],
  )

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) setOpen(false)
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [open])

  const sorted = [...conversations].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  )

  // ─── Sidebar (conversations list) ───────────────────────────────────────────
  const sidebarContent = (
    <div className="flex h-full flex-col">
      <div className="border-b p-2">
        <button
          className="flex w-full items-center justify-center gap-1.5 rounded-md border bg-background px-2 py-1.5 text-xs hover:bg-accent"
          onClick={handleNewChat}
        >
          <Plus className="h-3 w-3" />
          新对话
        </button>
      </div>
      <div className="flex-1 overflow-y-auto py-1">
        {sorted.length === 0 ? (
          <p className="px-3 py-4 text-center text-xs text-muted-foreground">暂无对话</p>
        ) : (
          sorted.map((conv) => (
            <div
              key={conv.id}
              className={cn(
                "mx-1 my-0.5 cursor-pointer rounded-md px-2 py-1.5 text-xs transition-colors",
                conv.id === activeConvId
                  ? "bg-primary/10 text-primary"
                  : "text-foreground hover:bg-accent",
              )}
              onClick={() => handleSelectConv(conv.id)}
            >
              <div className="line-clamp-2 font-medium leading-snug">{conv.title}</div>
              <div className="mt-0.5 text-[10px] text-muted-foreground">
                {formatTime(conv.updatedAt)}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )

  // ─── Chat area ───────────────────────────────────────────────────────────────
  const chatContent = (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {!activeConvId && messages.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-center text-muted-foreground">
          <div>
            <MessageSquare className="mx-auto mb-2 h-7 w-7 opacity-25" />
            <p className="text-sm">开始新对话</p>
            <p className="mt-1 text-xs opacity-60">在下方输入消息</p>
          </div>
        </div>
      ) : (
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2">
          <div className="flex flex-col gap-3">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={cn(
                  "max-w-[85%] rounded-xl px-3 py-2 text-sm",
                  msg.role === "user"
                    ? "ml-auto bg-primary text-primary-foreground"
                    : "bg-muted text-foreground",
                )}
              >
                <p className="whitespace-pre-wrap break-words">{msg.contentText}</p>
                <p className="mt-1 text-right text-[10px] opacity-50">
                  {formatTime(msg.createdAt)}
                </p>
              </div>
            ))}
            {sending && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                思考中…
              </div>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className="border-t px-3 py-1.5 text-xs text-destructive">{error}</div>
      )}

      <div className="flex-shrink-0 border-t px-2 py-2">
        {webSearchEnabled && (
          <div className="mb-1.5 flex items-center gap-1">
            <button
              type="button"
              onClick={() => setUseWebSearch((v) => !v)}
              disabled={sending}
              className={cn(
                "inline-flex h-6 items-center gap-1 rounded px-2 text-xs transition-colors",
                useWebSearch
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60",
              )}
            >
              <Globe2 className="h-3 w-3" />
              联网搜索
              <span
                className={cn(
                  "ml-0.5 h-1.5 w-1.5 rounded-full",
                  useWebSearch ? "bg-emerald-500" : "bg-muted-foreground/30",
                )}
              />
            </button>
          </div>
        )}
        <div className="flex items-end gap-1.5">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入消息… (Enter 发送)"
            rows={isMobile ? 1 : 2}
            disabled={sending}
            className="min-h-[44px] flex-1 resize-none rounded-lg border bg-background px-2.5 py-2 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
          />
          <button
            onClick={() => void handleSend()}
            disabled={!input.trim() || sending}
            className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground disabled:opacity-40 hover:bg-primary/90"
          >
            {sending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>
    </div>
  )

  return (
    <>
      {open && (
        <div
          className={cn(
            "fixed z-50 flex flex-col overflow-hidden rounded-xl border bg-background shadow-2xl ring-1 ring-border/50",
            isMobile ? "left-2 right-2" : "right-4",
            !isMobile && minimized ? "h-10" : "",
          )}
          style={
            isMobile
              ? { bottom: panelBottom, height: "min(480px, 65svh)" }
              : minimized
                ? { width: size.w }
                : { width: size.w, height: size.h, bottom: 64 }
          }
        >
          {/* Title bar */}
          <div className="flex h-10 flex-shrink-0 items-center justify-between border-b px-3">
            <span className="flex items-center gap-1.5 text-sm font-medium">
              {isMobile && mobileView === "chat" && (
                <button
                  className="flex h-6 w-6 items-center justify-center rounded hover:bg-muted"
                  onClick={() => setMobileView("sidebar")}
                  title="对话列表"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                </button>
              )}
              <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
              {isMobile && mobileView === "sidebar" ? "对话列表" : "Chat"}
            </span>
            <div className="flex items-center gap-1">
              {isMobile && mobileView === "sidebar" && (
                <button
                  className="flex h-6 items-center gap-1 rounded px-2 text-xs hover:bg-muted"
                  onClick={handleNewChat}
                >
                  <Plus className="h-3 w-3" />
                  新对话
                </button>
              )}
              {!isMobile && (
                <button
                  className="flex h-6 w-6 items-center justify-center rounded hover:bg-muted"
                  onClick={() => setMinimized((v) => !v)}
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                className="flex h-6 w-6 items-center justify-center rounded hover:bg-muted"
                onClick={() => setOpen(false)}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {(!isMobile ? !minimized : true) && (
            isMobile ? (
              // Mobile: show sidebar OR chat (no overlap, no z-index conflict)
              mobileView === "sidebar" ? (
                <div className="min-h-0 flex-1 overflow-hidden bg-muted/30">
                  {sidebarContent}
                </div>
              ) : (
                chatContent
              )
            ) : (
              // Desktop: sidebar + chat side by side
              <div className="flex min-h-0 flex-1 overflow-hidden">
                <div className="flex w-[180px] flex-shrink-0 flex-col border-r bg-muted/30">
                  {sidebarContent}
                </div>
                {chatContent}
              </div>
            )
          )}

          {/* SE resize handle — desktop only */}
          {!isMobile && !minimized && (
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
          "fixed z-50 flex items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-all hover:scale-105 hover:shadow-xl active:scale-95",
          isMobile ? "right-4 h-12 w-12" : "right-4 h-10 w-10",
          open && "rotate-90 opacity-80",
        )}
        style={{ bottom: isMobile ? panelBottom - 52 : 16 }}
        onClick={() => {
          if (open) {
            setOpen(false)
          } else {
            setOpen(true)
            setMinimized(false)
            setMobileView("chat")
          }
        }}
        title="Chat"
      >
        <MessageSquare className="h-5 w-5" />
      </button>
    </>
  )
}
