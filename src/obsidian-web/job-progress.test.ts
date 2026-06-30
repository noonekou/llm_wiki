import { describe, expect, it } from "vitest"

import type { JobEvent, JobSummary } from "../hosted/types"
import { parseProgressFraction, summarizeHostedJobProgress } from "./job-progress"

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "job-1",
    projectId: "project-1",
    jobType: "ingest",
    status: "running",
    payloadJson: {},
    createdAt: "2026-06-26T00:00:00Z",
    ...overrides,
  }
}

function event(message: string, id = 1): JobEvent {
  return {
    id,
    level: "progress",
    message,
    createdAt: "2026-06-26T00:00:00Z",
  }
}

describe("parseProgressFraction", () => {
  it("extracts current, total, and percent from progress text", () => {
    expect(parseProgressFraction("Summarizing foo.md (2/5)")).toEqual({
      current: 2,
      total: 5,
      percent: 40,
    })
  })

  it("returns null when there is no fraction", () => {
    expect(parseProgressFraction("Rebuilding wiki overview")).toBeNull()
  })
})

describe("summarizeHostedJobProgress", () => {
  it("uses the latest event detail and parsed percent", () => {
    const summary = summarizeHostedJobProgress(job(), [
      event("Summarizing one.md (1/3)", 1),
      event("Summarizing two.md (2/3)", 2),
    ])

    expect(summary.detail).toBe("Summarizing two.md (2/3)")
    expect(summary.percent).toBe(67)
    expect(summary.current).toBe(2)
    expect(summary.total).toBe(3)
  })

  it("falls back to queue text when no events exist yet", () => {
    const summary = summarizeHostedJobProgress(job({ status: "queued" }), [])

    expect(summary.detail).toBe("任务已排队，等待开始。")
    expect(summary.percent).toBeNull()
  })
})
