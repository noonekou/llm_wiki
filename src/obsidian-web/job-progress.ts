import type { JobEvent, JobSummary } from "../hosted/types"

export interface HostedJobProgress {
  jobId: string
  jobType: JobSummary["jobType"]
  status: JobSummary["status"]
  label: string
  detail: string
  percent: number | null
  current: number | null
  total: number | null
}

const JOB_LABELS: Record<JobSummary["jobType"], string> = {
  ingest: "Ingest",
  rescan: "扫描",
  reindex: "重建索引",
  chat: "Chat",
}

export function parseProgressFraction(message: string): {
  current: number
  total: number
  percent: number
} | null {
  const match = message.match(/\((\d+)\s*\/\s*(\d+)\)/)
  if (!match) {
    return null
  }
  const current = Number(match[1])
  const total = Number(match[2])
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) {
    return null
  }
  const percent = Math.max(0, Math.min(100, Math.round((current / total) * 100)))
  return { current, total, percent }
}

export function summarizeHostedJobProgress(
  job: JobSummary,
  events: JobEvent[],
): HostedJobProgress {
  const sortedEvents = [...events].sort((left, right) => left.id - right.id)
  const latestEvent = sortedEvents.length > 0 ? sortedEvents[sortedEvents.length - 1] : null
  const detail =
    latestEvent?.message ||
    (job.status === "queued"
      ? "任务已排队，等待开始。"
      : job.status === "running"
        ? "任务正在执行。"
        : job.status === "succeeded"
          ? "任务已完成。"
          : job.status === "failed"
            ? job.errorText || "任务失败。"
            : "任务已结束。")
  const fraction = parseProgressFraction(detail)

  return {
    jobId: job.id,
    jobType: job.jobType,
    status: job.status,
    label: JOB_LABELS[job.jobType],
    detail,
    percent: fraction?.percent ?? null,
    current: fraction?.current ?? null,
    total: fraction?.total ?? null,
  }
}
