import type {
  ChatResponse,
  ConversationsResponse,
  FileContentResponse,
  FileWriteResponse,
  FilesResponse,
  GraphResponse,
  HealthResponse,
  JobEventsResponse,
  JobResponse,
  JobsResponse,
  LoginResponse,
  LlmSettingsResponse,
  MessagesResponse,
  DeleteProjectResponse,
  ProjectMembersResponse,
  ProjectResponse,
  ProjectsResponse,
  ProjectRole,
  SearchResponse,
  TestLlmResponse,
  UpdateLlmSettingsRequest,
  UploadsResponse,
  ApiErrorResponse,
} from "./types"

export class HostedApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = "HostedApiError"
    this.status = status
    this.code = code
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

function resolveApiBaseUrl(): string {
  if (typeof window !== "undefined") {
    const { hostname, protocol } = window.location
    if (hostname === "localhost" || hostname === "127.0.0.1") {
      return `${protocol}//${hostname}:8787`
    }
  }

  const explicit = import.meta.env.VITE_LLM_WIKI_SERVER_URL?.trim()
  if (explicit) {
    return trimTrailingSlash(explicit)
  }

  if (typeof window === "undefined") {
    return "http://127.0.0.1:8787"
  }

  return trimTrailingSlash(window.location.origin)
}

function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") {
      continue
    }
    query.set(key, String(value))
  }
  const serialized = query.toString()
  return serialized ? `?${serialized}` : ""
}

function toErrorMessage(fallback: string, payload: unknown): { message: string; code?: string } {
  if (!payload || typeof payload !== "object") {
    return { message: fallback }
  }
  const candidate = payload as ApiErrorResponse
  return {
    message: candidate.error?.trim() || candidate.message?.trim() || fallback,
    code: candidate.code,
  }
}

type RequestOptions = Omit<RequestInit, "body"> & {
  bodyJson?: unknown
  body?: BodyInit | null
}

export interface UploadFileInput {
  file: File
  relativePath?: string
}

export const apiBaseUrl = resolveApiBaseUrl()

async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { bodyJson, body, headers, ...rest } = options
  const requestHeaders = new Headers(headers)
  const finalBody = bodyJson === undefined ? body : JSON.stringify(bodyJson)
  if (bodyJson !== undefined && !requestHeaders.has("Content-Type")) {
    requestHeaders.set("Content-Type", "application/json")
  }

  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...rest,
    headers: requestHeaders,
    body: finalBody,
  })

  const text = await response.text()
  const payload = text ? safeJsonParse(text) : null
  if (!response.ok) {
    const fallback = `${response.status} ${response.statusText}`.trim()
    const { message, code } = toErrorMessage(fallback, payload)
    throw new HostedApiError(message, response.status, code)
  }

  return payload as T
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return { message: text }
  }
}

export const hostedApi = {
  baseUrl: apiBaseUrl,
  health(): Promise<HealthResponse> {
    return requestJson<HealthResponse>("/api/v1/health")
  },
  me(): Promise<LoginResponse> {
    return requestJson<LoginResponse>("/api/v1/me")
  },
  listProjects(): Promise<ProjectsResponse> {
    return requestJson<ProjectsResponse>("/api/v1/projects")
  },
  createProject(name: string): Promise<ProjectResponse> {
    return requestJson<ProjectResponse>("/api/v1/projects", {
      method: "POST",
      bodyJson: { name },
    })
  },
  deleteProject(projectId: string): Promise<DeleteProjectResponse> {
    return requestJson<DeleteProjectResponse>(`/api/v1/projects/${projectId}`, {
      method: "DELETE",
    })
  },
  getProject(projectId: string): Promise<ProjectResponse> {
    return requestJson<ProjectResponse>(`/api/v1/projects/${projectId}`)
  },
  listMembers(projectId: string): Promise<ProjectMembersResponse> {
    return requestJson<ProjectMembersResponse>(`/api/v1/projects/${projectId}/members`)
  },
  addMember(projectId: string, userId: string, role: ProjectRole): Promise<ProjectMembersResponse> {
    return requestJson<ProjectMembersResponse>(`/api/v1/projects/${projectId}/members`, {
      method: "POST",
      bodyJson: { userId, role },
    })
  },
  updateMember(
    projectId: string,
    userId: string,
    role: ProjectRole,
  ): Promise<ProjectMembersResponse> {
    return requestJson<ProjectMembersResponse>(
      `/api/v1/projects/${projectId}/members/${userId}`,
      {
        method: "PATCH",
        bodyJson: { role },
      },
    )
  },
  deleteMember(projectId: string, userId: string): Promise<ProjectMembersResponse> {
    return requestJson<ProjectMembersResponse>(
      `/api/v1/projects/${projectId}/members/${userId}`,
      {
        method: "DELETE",
      },
    )
  },
  listFiles(projectId: string, root = "all", recursive = true): Promise<FilesResponse> {
    return requestJson<FilesResponse>(
      `/api/v1/projects/${projectId}/files${buildQuery({ root, recursive })}`,
    )
  },
  getFileContent(projectId: string, path: string): Promise<FileContentResponse> {
    return requestJson<FileContentResponse>(
      `/api/v1/projects/${projectId}/files/content${buildQuery({ path })}`,
    )
  },
  putFileContent(
    projectId: string,
    path: string,
    content: string,
    expectedRevision?: number,
  ): Promise<FileWriteResponse> {
    return requestJson<FileWriteResponse>(
      `/api/v1/projects/${projectId}/files/content${buildQuery({ path })}`,
      {
        method: "PUT",
        bodyJson: { content, expectedRevision },
      },
    )
  },
  deleteFileContent(projectId: string, path: string): Promise<FileWriteResponse> {
    return requestJson<FileWriteResponse>(
      `/api/v1/projects/${projectId}/files/content${buildQuery({ path })}`,
      {
        method: "DELETE",
      },
    )
  },
  uploadFiles(projectId: string, files: UploadFileInput[]): Promise<UploadsResponse> {
    const form = new FormData()
    for (const { file, relativePath } of files) {
      const fallbackRelativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath
        ?.replace(/^\/+/, "")
        .trim()
      const uploadPath = relativePath?.replace(/^\/+/, "").trim() || fallbackRelativePath || file.name
      form.append("files", file, uploadPath)
    }
    return requestJson<UploadsResponse>(`/api/v1/projects/${projectId}/uploads`, {
      method: "POST",
      body: form,
    })
  },
  searchProject(
    projectId: string,
    query: string,
    topK = 20,
    includeContent = false,
  ): Promise<SearchResponse> {
    return requestJson<SearchResponse>(`/api/v1/projects/${projectId}/search`, {
      method: "POST",
      bodyJson: {
        query,
        topK,
        includeContent,
      },
    })
  },
  graphProject(
    projectId: string,
    options: {
      q?: string
      nodeType?: string
      limit?: number
    } = {},
  ): Promise<GraphResponse> {
    return requestJson<GraphResponse>(
      `/api/v1/projects/${projectId}/graph${buildQuery({
        q: options.q,
        node_type: options.nodeType,
        limit: options.limit,
      })}`,
    )
  },
  listConversations(projectId: string): Promise<ConversationsResponse> {
    return requestJson<ConversationsResponse>(`/api/v1/projects/${projectId}/conversations`)
  },
  createConversation(projectId: string, title?: string): Promise<ConversationsResponse> {
    return requestJson<ConversationsResponse>(`/api/v1/projects/${projectId}/conversations`, {
      method: "POST",
      bodyJson: { title },
    })
  },
  listMessages(projectId: string, conversationId: string): Promise<MessagesResponse> {
    return requestJson<MessagesResponse>(
      `/api/v1/projects/${projectId}/conversations/${conversationId}/messages`,
    )
  },
  sendChat(
    projectId: string,
    message: string,
    conversationId?: string,
    title?: string,
    useWebSearch?: boolean,
  ): Promise<ChatResponse> {
    return requestJson<ChatResponse>(`/api/v1/projects/${projectId}/chat`, {
      method: "POST",
      bodyJson: { message, conversationId, title, useWebSearch },
    })
  },
  listJobs(projectId: string): Promise<JobsResponse> {
    return requestJson<JobsResponse>(`/api/v1/projects/${projectId}/jobs`)
  },
  createIngestJob(projectId: string, paths: string[]): Promise<JobResponse> {
    return requestJson<JobResponse>(`/api/v1/projects/${projectId}/jobs/ingest`, {
      method: "POST",
      bodyJson: { paths },
    })
  },
  createRescanJob(projectId: string): Promise<JobResponse> {
    return requestJson<JobResponse>(`/api/v1/projects/${projectId}/jobs/rescan`, {
      method: "POST",
      bodyJson: {},
    })
  },
  createReindexJob(projectId: string): Promise<JobResponse> {
    return requestJson<JobResponse>(`/api/v1/projects/${projectId}/jobs/reindex`, {
      method: "POST",
      bodyJson: {},
    })
  },
  getJobEvents(projectId: string, jobId: string): Promise<JobEventsResponse> {
    return requestJson<JobEventsResponse>(`/api/v1/projects/${projectId}/jobs/${jobId}/events`)
  },
  getLlmSettings(): Promise<LlmSettingsResponse> {
    return requestJson<LlmSettingsResponse>("/api/v1/settings/llm")
  },
  saveLlmSettings(req: UpdateLlmSettingsRequest): Promise<LlmSettingsResponse> {
    return requestJson<LlmSettingsResponse>("/api/v1/settings/llm", {
      method: "PUT",
      bodyJson: req,
    })
  },
  deleteLlmSettings(): Promise<LlmSettingsResponse> {
    return requestJson<LlmSettingsResponse>("/api/v1/settings/llm", {
      method: "DELETE",
    })
  },
  testLlmSettings(req: UpdateLlmSettingsRequest): Promise<TestLlmResponse> {
    return requestJson<TestLlmResponse>("/api/v1/settings/llm/test", {
      method: "POST",
      bodyJson: req,
    })
  },
}
