import { useEffect, useState } from "react"
import { AlertCircle, CheckCircle2, Loader2, Lock, Wifi } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { hostedApi } from "../hosted/api"
import type { LlmSettingsResponse } from "../hosted/types"

const PROVIDERS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "custom", label: "Custom" },
] as const

const API_MODES = [
  { value: "chat_completions", label: "Chat Completions (OpenAI-compatible)" },
  { value: "responses", label: "Responses API (OpenAI o-series)" },
  { value: "anthropic_messages", label: "Anthropic Messages" },
] as const

interface Props {
  open: boolean
  onClose: () => void
  onSaved: () => void
}

export function HostedLlmSettingsDialog({ open, onClose, onSaved }: Props) {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs: number; error?: string } | null>(null)

  const [current, setCurrent] = useState<LlmSettingsResponse | null>(null)
  const [provider, setProvider] = useState("openai")
  const [model, setModel] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [apiMode, setApiMode] = useState("chat_completions")

  useEffect(() => {
    if (!open) return
    setSaved(false)
    setError(null)
    setTestResult(null)
    setLoading(true)
    hostedApi
      .getLlmSettings()
      .then((data) => {
        setCurrent(data)
        setProvider(data.provider ?? "openai")
        setModel(data.model ?? "")
        setApiKey(data.apiKeySet ? "********" : "")
        setBaseUrl(data.baseUrl ?? "")
        setApiMode(data.apiMode ?? "chat_completions")
      })
      .catch((err) => setError(String(err)))
      .finally(() => setLoading(false))
  }, [open])

  // Auto-set sensible defaults when provider changes
  const handleProviderChange = (p: string) => {
    setProvider(p)
    if (p === "openai") {
      setBaseUrl("https://api.openai.com/v1")
      setApiMode("chat_completions")
    } else if (p === "anthropic") {
      setBaseUrl("https://api.anthropic.com")
      setApiMode("anthropic_messages")
    } else {
      setBaseUrl("")
      setApiMode("chat_completions")
    }
  }

  const handleTest = async () => {
    setError(null)
    setTestResult(null)
    setTesting(true)
    try {
      const result = await hostedApi.testLlmSettings({
        provider,
        model: model.trim(),
        apiKey: apiKey || "********",
        baseUrl: baseUrl.trim() || undefined,
        apiMode,
      })
      setTestResult(result)
    } catch (err) {
      setError(String(err))
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    setError(null)
    setSaved(false)
    setSaving(true)
    try {
      await hostedApi.saveLlmSettings({
        provider,
        model: model.trim(),
        apiKey: apiKey || "********",
        baseUrl: baseUrl.trim() || undefined,
        apiMode,
      })
      setSaved(true)
      onSaved()
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleClear = async () => {
    setError(null)
    setSaving(true)
    try {
      await hostedApi.deleteLlmSettings()
      onSaved()
      onClose()
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  const readonly = current?.readonly ?? false
  const isCustom = provider === "custom"

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-xl">
        <div className="mb-5 flex items-center gap-3">
          <div className="text-lg font-semibold">LLM 配置</div>
          {readonly && (
            <span className="flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
              <Lock className="size-3" />
              环境变量锁定
            </span>
          )}
          {current && !readonly && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {current.source === "saved" ? "已保存" : current.source === "desktop" ? "桌面应用" : "未配置"}
            </span>
          )}
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-4">
            {/* Provider */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Provider</label>
              <div className="flex gap-2">
                {PROVIDERS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    disabled={readonly}
                    onClick={() => handleProviderChange(p.value)}
                    className={cn(
                      "flex-1 rounded-lg border px-3 py-2 text-sm transition-colors",
                      provider === p.value
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border hover:bg-muted/60",
                      readonly && "cursor-not-allowed opacity-60",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Model */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Model</label>
              <Input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={
                  provider === "openai"
                    ? "gpt-4.1-mini"
                    : provider === "anthropic"
                      ? "claude-sonnet-4-6"
                      : "qwen3:8b"
                }
                disabled={readonly}
              />
            </div>

            {/* API Key */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">API Key</label>
              <Input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={current?.apiKeySet ? "已设置，留空不修改" : "sk-..."}
                disabled={readonly}
              />
            </div>

            {/* Base URL (always shown for custom, optional hint for others) */}
            {isCustom && (
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Base URL</label>
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="http://127.0.0.1:11434/v1"
                  disabled={readonly}
                />
              </div>
            )}

            {/* API Mode (shown for custom) */}
            {isCustom && (
              <div className="space-y-1.5">
                <label className="text-sm font-medium">API Mode</label>
                <div className="space-y-1">
                  {API_MODES.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      disabled={readonly}
                      onClick={() => setApiMode(m.value)}
                      className={cn(
                        "w-full rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                        apiMode === m.value
                          ? "border-primary bg-primary/10 font-medium text-primary"
                          : "border-border hover:bg-muted/60",
                        readonly && "cursor-not-allowed opacity-60",
                      )}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/30 dark:bg-red-900/20 dark:text-red-300">
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                {error}
              </div>
            )}

            {saved && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700 dark:border-emerald-900/30 dark:bg-emerald-900/20 dark:text-emerald-300">
                <CheckCircle2 className="size-4 shrink-0" />
                配置已保存
              </div>
            )}

            {testResult && (
              <div className={cn(
                "flex items-center gap-2 rounded-xl border px-3 py-2 text-sm",
                testResult.ok
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/30 dark:bg-emerald-900/20 dark:text-emerald-300"
                  : "border-red-200 bg-red-50 text-red-700 dark:border-red-900/30 dark:bg-red-900/20 dark:text-red-300",
              )}>
                {testResult.ok
                  ? <CheckCircle2 className="size-4 shrink-0" />
                  : <AlertCircle className="size-4 shrink-0" />}
                <span className="flex-1">
                  {testResult.ok
                    ? `连接成功 · ${testResult.latencyMs}ms`
                    : testResult.error ?? "连接失败"}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="mt-6 flex gap-2">
          {!readonly && !loading && (
            <>
              <Button
                onClick={() => void handleSave()}
                disabled={saving || testing || !model.trim()}
                className="flex-1"
              >
                {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
                保存
              </Button>
              <Button
                variant="outline"
                onClick={() => void handleTest()}
                disabled={saving || testing || !model.trim()}
                title="测试连接"
              >
                {testing ? <Loader2 className="size-4 animate-spin" /> : <Wifi className="size-4" />}
              </Button>
              {current?.source === "saved" && (
                <Button
                  variant="outline"
                  onClick={() => void handleClear()}
                  disabled={saving || testing}
                >
                  清除
                </Button>
              )}
            </>
          )}
          <Button variant="outline" onClick={onClose} className={readonly || loading ? "flex-1" : ""}>
            关闭
          </Button>
        </div>
      </div>
    </div>
  )
}
