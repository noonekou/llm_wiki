export interface HealthResponse {
  ok: boolean
  service: string
  version: string
  workspaceRoot: string
  demoAuth: boolean
  databaseEnabled: boolean
  metadataBackend: string
  llmEnabled: boolean
  webSearchEnabled: boolean
}

export interface LlmSettingsResponse {
  configured: boolean
  /** true when config comes from env vars and cannot be changed via the web UI */
  readonly: boolean
  /** "env" | "saved" | "desktop" | "none" */
  source: string
  provider?: string
  model?: string
  /** true when api_key is non-empty (key itself is never sent to the browser) */
  apiKeySet: boolean
  baseUrl?: string
  apiMode?: string
}

export interface UpdateLlmSettingsRequest {
  provider: string
  model: string
  /** Send "********" to keep the existing key unchanged */
  apiKey: string
  baseUrl?: string
  apiMode: string
}

export interface TestLlmResponse {
  ok: boolean
  latencyMs: number
  error?: string
}

export interface UserSummary {
  id: string
  email: string
  name: string
}

export interface LoginResponse {
  ok: boolean
  user: UserSummary
}

export type ProjectRole = "owner" | "editor" | "reviewer" | "viewer"
export type ProjectStatus = "active" | "archived"

export interface ProjectSummary {
  id: string
  name: string
  slug: string
  workspacePath: string
  ownerUserId: string
  status: ProjectStatus
  createdAt: string
  updatedAt: string
}

export interface ProjectsResponse {
  ok: boolean
  projects: ProjectSummary[]
}

export interface ProjectResponse {
  ok: boolean
  project: ProjectSummary
}

export interface DeleteProjectResponse {
  ok: boolean
  deletedProjectId: string
}

export interface ProjectMember {
  userId: string
  role: ProjectRole
  createdAt: string
}

export interface ProjectMembersResponse {
  ok: boolean
  members: ProjectMember[]
}

export interface FileNode {
  name: string
  path: string
  isDir?: boolean
  is_dir?: boolean
  children?: FileNode[]
}

export function isHostedDirectory(node: FileNode): boolean {
  return node.isDir ?? node.is_dir ?? false
}

export interface FilesResponse {
  ok: boolean
  root: string
  files: FileNode[]
}

export interface FileContentResponse {
  ok: boolean
  path: string
  content: string
  revision: number
  mimeType: string
}

export interface FileWriteResponse {
  ok: boolean
  path: string
  revision: number
}

export interface UploadItem {
  path: string
  sizeBytes: number
}

export interface UploadsResponse {
  ok: boolean
  uploaded: UploadItem[]
}

export type JobType = "ingest" | "rescan" | "reindex" | "chat"
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"

export interface JobSummary {
  id: string
  projectId: string
  jobType: JobType
  status: JobStatus
  payloadJson: unknown
  resultJson?: unknown
  errorText?: string
  startedAt?: string
  finishedAt?: string
  createdAt: string
}

export interface JobEvent {
  id: number
  level: string
  message: string
  createdAt: string
}

export interface JobsResponse {
  ok: boolean
  jobs: JobSummary[]
}

export interface JobResponse {
  ok: boolean
  job: JobSummary
}

export interface JobEventsResponse {
  ok: boolean
  events: JobEvent[]
}

export interface ConversationSummary {
  id: string
  projectId: string
  createdBy: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface ChatMessage {
  id: string
  conversationId: string
  role: string
  contentText: string
  createdBy?: string
  createdAt: string
}

export interface ConversationsResponse {
  ok: boolean
  conversations: ConversationSummary[]
}

export interface MessagesResponse {
  ok: boolean
  messages: ChatMessage[]
}

export interface MessageResponse {
  ok: boolean
  message: ChatMessage
}

export interface ChatReference {
  title: string
  path: string
  snippet: string
}

export interface ChatResponse {
  ok: boolean
  conversation: ConversationSummary
  userMessage: ChatMessage
  assistantMessage: ChatMessage
  job: JobSummary
  references: ChatReference[]
}

export interface SearchImageRef {
  url: string
  alt: string
}

export interface SearchResult {
  path: string
  title: string
  snippet: string
  titleMatch: boolean
  score: number
  images: SearchImageRef[]
  content?: string
}

export interface SearchResponse {
  ok: boolean
  mode: string
  tokenHits: number
  vectorHits: number
  results: SearchResult[]
}

export interface GraphNode {
  id: string
  label: string
  nodeType: string
  path: string
  linkCount: number
}

export interface GraphEdge {
  source: string
  target: string
  weight: number
}

export interface GraphResponse {
  ok: boolean
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export interface ApiErrorResponse {
  ok?: boolean
  error?: string
  code?: string
  message?: string
}
