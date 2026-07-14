import { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import type { FormEvent, ReactNode, RefObject } from "react"
import {
  ArrowUpRight,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Clock,
  FolderOpen,
  FolderSync,
  LoaderCircle,
  Moon,
  Network,
  Plus,
  RefreshCcw,
  Search,
  Settings,
  Sun,
  Tag,
  Trash2,
  Upload,
} from "lucide-react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

import logoImg from "@/assets/logo.jpg"
import { FileTreeView, type FileTreeViewNode } from "@/components/layout/file-tree-view"
import { Button } from "@/components/ui/button"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sidebar,
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { parseFrontmatter, type FrontmatterValue } from "@/lib/frontmatter"
import { transformImageEmbeds, transformWikilinks } from "@/lib/wikilink-transform"
import { cn } from "@/lib/utils"

import { HostedApiError, hostedApi, type UploadFileInput } from "../hosted/api"
import {
  applyHostedTheme,
  readHostedThemePreference,
  saveHostedThemePreference,
  type HostedTheme,
} from "../hosted/theme"
import type {
  FileContentResponse,
  FileNode,
  GraphNode as ApiGraphNode,
  HealthResponse,
  JobEvent,
  JobSummary,
  ProjectSummary,
  UserSummary,
} from "../hosted/types"
import { isHostedDirectory } from "../hosted/types"
import { summarizeHostedJobProgress, type HostedJobProgress } from "./job-progress"
import { resolveHostedMarkdownLink } from "./markdown-link-navigation"
import { HostedFloatingChat } from "./HostedFloatingChat"
import { HostedLlmSettingsDialog } from "./HostedLlmSettingsDialog"
import { HostedGraphView } from "./HostedGraphView"

const SELECTED_PROJECT_STORAGE_KEY = "llm-wiki-obsidian-web-selected-project"
const MOBILE_QUERY = "(max-width: 900px)"
const SCAFFOLD_FILE_PATHS = new Set([
  "purpose.md",
  "schema.md",
  "wiki/index.md",
  "wiki/overview.md",
  "wiki/log.md",
])

type MobilePanel = "projects" | "files" | "preview"
type WorkspaceAction = "rescan" | "reindex" | null
type ViewMode = "file" | "graph"

interface BrowserFileSystemFileHandle {
  kind: "file"
  name: string
  getFile(): Promise<File>
}

interface BrowserFileSystemDirectoryHandle {
  kind: "directory"
  name: string
  values(): AsyncIterable<BrowserFileSystemFileHandle | BrowserFileSystemDirectoryHandle>
}

interface BrowserDirectoryPickerWindow extends Window {
  showDirectoryPicker?: () => Promise<BrowserFileSystemDirectoryHandle>
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

function useIsMobileViewport(query = MOBILE_QUERY): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : false,
  )

  useEffect(() => {
    if (typeof window === "undefined") {
      return
    }

    const mediaQuery = window.matchMedia(query)
    const handleChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches)
    }

    setMatches(mediaQuery.matches)
    mediaQuery.addEventListener("change", handleChange)

    return () => {
      mediaQuery.removeEventListener("change", handleChange)
    }
  }, [query])

  return matches
}

function flattenFileTree(nodes: FileNode[], depth = 0): Array<FileNode & { depth: number }> {
  const flattened: Array<FileNode & { depth: number }> = []
  for (const node of nodes) {
    flattened.push({ ...node, depth })
    if (node.children?.length) {
      flattened.push(...flattenFileTree(node.children, depth + 1))
    }
  }
  return flattened
}

function mapTreeNode(node: FileNode): FileTreeViewNode {
  return {
    name: node.name,
    path: node.path,
    isDirectory: isHostedDirectory(node),
    children: node.children?.map(mapTreeNode),
  }
}

function isPreviewableTextPath(path: string): boolean {
  const lower = path.toLowerCase()
  return [
    ".md",
    ".markdown",
    ".txt",
    ".json",
    ".csv",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".rs",
    ".py",
    ".yaml",
    ".yml",
    ".toml",
    ".sh",
    ".html",
    ".css",
  ].some((extension) => lower.endsWith(extension))
}

function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".markdown")
}

function slugifyTitle(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function isPendingJob(job: JobSummary): boolean {
  return job.status === "queued" || job.status === "running"
}

function getSourceSignature(nodes: FileNode[]): string {
  return flattenFileTree(nodes)
    .filter((node) => !isHostedDirectory(node) && node.path.startsWith("raw/sources/"))
    .map((node) => node.path)
    .sort((left, right) => left.localeCompare(right))
    .join("|")
}

function projectHasUserContent(nodes: FileNode[]): boolean {
  return flattenFileTree(nodes).some(
    (node) => !isHostedDirectory(node) && !SCAFFOLD_FILE_PATHS.has(node.path),
  )
}

function pickDefaultFilePath(nodes: FileNode[]): string | null {
  if (!projectHasUserContent(nodes)) {
    return null
  }

  const files = flattenFileTree(nodes).filter((node) => !isHostedDirectory(node))
  const preferredPaths = ["wiki/overview.md", "wiki/index.md", "purpose.md", "schema.md"]
  for (const preferredPath of preferredPaths) {
    const match = files.find((node) => node.path === preferredPath)
    if (match) {
      return match.path
    }
  }

  return files.find((node) => isPreviewableTextPath(node.path))?.path ?? files[0]?.path ?? null
}

function formatTimestamp(value?: string): string {
  if (!value) {
    return "未开始"
  }
  return new Date(value).toLocaleString()
}

function readStoredProjectId(): string | null {
  if (typeof window === "undefined") {
    return null
  }
  return window.localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)
}

function storeProjectId(projectId: string | null): void {
  if (typeof window === "undefined") {
    return
  }
  if (projectId) {
    window.localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, projectId)
  } else {
    window.localStorage.removeItem(SELECTED_PROJECT_STORAGE_KEY)
  }
}

function openPicker(ref: RefObject<HTMLInputElement | null>): void {
  ref.current?.click()
}

function buildUploadInput(file: File): UploadFileInput {
  const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath
    ?.replace(/^\/+/, "")
    .trim()
  return { file, relativePath }
}

async function collectDirectoryUploadInputs(
  directoryHandle: BrowserFileSystemDirectoryHandle,
): Promise<UploadFileInput[]> {
  const uploads: UploadFileInput[] = []

  async function walkDirectory(
    handle: BrowserFileSystemDirectoryHandle,
    prefix: string,
  ): Promise<void> {
    for await (const entry of handle.values()) {
      const nextPath = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.kind === "directory") {
        await walkDirectory(entry, nextPath)
        continue
      }
      const file = await entry.getFile()
      uploads.push({ file, relativePath: nextPath })
    }
  }

  await walkDirectory(directoryHandle, "")
  return uploads
}

function unwrapHostedWikilink(value: string): { slug: string; label: string } {
  const match = value.trim().match(/^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/)
  if (!match) {
    const trimmed = value.trim()
    return { slug: trimmed, label: trimmed }
  }
  const slug = match[1].trim()
  const alias = match[2]?.trim()
  return { slug, label: alias && alias.length > 0 ? alias : slug }
}

function stringFrontmatterValue(value: FrontmatterValue | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function arrayFrontmatterValue(value: FrontmatterValue | undefined): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

function findHostedFilePath(
  tree: FileNode[],
  predicate: (path: string) => boolean,
): string | null {
  for (const node of flattenFileTree(tree)) {
    if (isHostedDirectory(node)) {
      continue
    }
    if (predicate(node.path)) {
      return node.path
    }
  }
  return null
}

function resolveHostedSourceReference(tree: FileNode[], reference: string): string | null {
  const { slug } = unwrapHostedWikilink(reference)
  const normalized = slug.replace(/^\/+/, "").replace(/\\/g, "/").trim()
  if (!normalized) {
    return null
  }
  if (normalized.startsWith("raw/") || normalized.startsWith("wiki/")) {
    return findHostedFilePath(tree, (path) => path === normalized)
  }

  const basename = normalized.split("/").pop()?.toLowerCase() ?? normalized.toLowerCase()
  return findHostedFilePath(
    tree,
    (path) =>
      (path.startsWith("raw/sources/") || path.startsWith("wiki/sources/")) &&
      path.split("/").pop()?.toLowerCase() === basename,
  )
}

function resolveHostedRelatedReference(tree: FileNode[], currentFilePath: string, reference: string): string | null {
  const { slug } = unwrapHostedWikilink(reference)
  if (!slug) {
    return null
  }
  if (slug.includes("/")) {
    return resolveHostedMarkdownLink(tree, currentFilePath, slug)
  }
  const fragmentTarget = slug.endsWith(".md") ? slug.slice(0, -3) : slug
  return resolveHostedMarkdownLink(tree, currentFilePath, `#${encodeURIComponent(fragmentTarget)}`)
}

export default function HostedApp() {
  const isMobile = useIsMobileViewport()
  const [theme, setTheme] = useState<HostedTheme>(() => readHostedThemePreference())
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [currentUser, setCurrentUser] = useState<UserSummary | null>(null)
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() => readStoredProjectId())
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [selectedFile, setSelectedFile] = useState<FileContentResponse | null>(null)
  const [pageLoading, setPageLoading] = useState(true)
  const [projectLoading, setProjectLoading] = useState(false)
  const [fileLoading, setFileLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [workspaceAction, setWorkspaceAction] = useState<WorkspaceAction>(null)
  const [jobs, setJobs] = useState<JobSummary[]>([])
  const [jobEventsById, setJobEventsById] = useState<Record<string, JobEvent[]>>({})
  const [createProjectName, setCreateProjectName] = useState("")
  const [creatingProject, setCreatingProject] = useState(false)
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null)
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [llmSettingsOpen, setLlmSettingsOpen] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>("file")
  const [fileFilter, setFileFilter] = useState("")
  const deferredFileFilter = useDeferredValue(fileFilter)
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("preview")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const directoryInputRef = useRef<HTMLInputElement | null>(null)
  const sourceSignatureRef = useRef("")
  const autoRescanSuppressedUntilRef = useRef(0)
  const selectedProjectIdRef = useRef<string | null>(selectedProjectId)
  const pendingJobsRef = useRef<JobSummary[]>([])

  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null
  const flatFiles = useMemo(() => flattenFileTree(fileTree), [fileTree])
  const totalFileCount = flatFiles.filter((node) => !isHostedDirectory(node)).length
  const wikiFileCount = flatFiles.filter(
    (node) =>
      !isHostedDirectory(node) &&
      (node.path === "purpose.md" || node.path === "schema.md" || node.path.startsWith("wiki/")),
  ).length
  const sourceFileCount = flatFiles.filter(
    (node) => !isHostedDirectory(node) && node.path.startsWith("raw/sources/"),
  ).length
  const projectIsEmpty = sourceFileCount === 0 && !projectHasUserContent(fileTree)
  const previewTree = useMemo(() => fileTree.map(mapTreeNode), [fileTree])
  const pendingJobs = useMemo(() => jobs.filter(isPendingJob), [jobs])
  pendingJobsRef.current = pendingJobs
  const pendingJobIds = useMemo(
    () => pendingJobs.map((j) => j.id).sort().join(","),
    [pendingJobs],
  )
  const pendingJobProgress = useMemo(
    () => pendingJobs.map((job) => summarizeHostedJobProgress(job, jobEventsById[job.id] ?? [])),
    [jobEventsById, pendingJobs],
  )

  const openProject = useCallback((projectId: string) => {
    startTransition(() => {
      setSelectedProjectId(projectId)
      setMobilePanel("preview")
      setErrorMessage(null)
      setNoticeMessage(null)
    })
  }, [])

  const loadProject = useCallback(async (projectId: string) => {
    const [projectResponse, filesResponse, jobsResponse] = await Promise.all([
      hostedApi.getProject(projectId),
      hostedApi.listFiles(projectId, "all", true),
      hostedApi.listJobs(projectId),
    ])

    if (selectedProjectIdRef.current !== projectId) {
      return
    }

    setProjects((current) =>
      current.map((project) => (project.id === projectId ? projectResponse.project : project)),
    )
    setFileTree(filesResponse.files)
    setJobs(jobsResponse.jobs)
    sourceSignatureRef.current = getSourceSignature(filesResponse.files)
    setSelectedFilePath((current) => {
      if (current && flattenFileTree(filesResponse.files).some((node) => node.path === current)) {
        return current
      }
      return pickDefaultFilePath(filesResponse.files)
    })
  }, [])

  useEffect(() => {
    applyHostedTheme(theme)
  }, [theme])

  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId
  }, [selectedProjectId])

  useEffect(() => {
    let cancelled = false

    void (async () => {
      try {
        const [healthResponse, meResponse, projectsResponse] = await Promise.all([
          hostedApi.health(),
          hostedApi.me(),
          hostedApi.listProjects(),
        ])
        if (cancelled) {
          return
        }

        setHealth(healthResponse)
        setCurrentUser(meResponse.user)
        setProjects(projectsResponse.projects)

        if (projectsResponse.projects.length === 0) {
          setCreateDialogOpen(true)
          setSelectedProjectId(null)
          return
        }

        const storedProjectId = readStoredProjectId()
        const nextProject =
          projectsResponse.projects.find((project) => project.id === storedProjectId) ??
          projectsResponse.projects[0]
        setSelectedProjectId(nextProject.id)
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(describeError(error))
        }
      } finally {
        if (!cancelled) {
          setPageLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (pageLoading) {
      return
    }
    storeProjectId(selectedProjectId)
  }, [pageLoading, selectedProjectId])

  useEffect(() => {
    if (!noticeMessage) {
      return
    }
    const timer = window.setTimeout(() => {
      setNoticeMessage(null)
    }, 2600)
    return () => {
      window.clearTimeout(timer)
    }
  }, [noticeMessage])

  useEffect(() => {
    if (!directoryInputRef.current) {
      return
    }
    directoryInputRef.current.setAttribute("webkitdirectory", "")
    directoryInputRef.current.setAttribute("directory", "")
  }, [])

  useEffect(() => {
    if (!selectedProjectId) {
      setFileTree([])
      setSelectedFilePath(null)
      setSelectedFile(null)
      setJobs([])
      setJobEventsById({})
      return
    }

    if (pageLoading) {
      return
    }

    let cancelled = false
    setProjectLoading(true)

    void (async () => {
      try {
        await loadProject(selectedProjectId)
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(describeError(error))
        }
      } finally {
        if (!cancelled) {
          setProjectLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [loadProject, pageLoading, selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId || pendingJobIds === "") {
      return
    }

    let cancelled = false

    const pollJobEvents = async (): Promise<void> => {
      try {
        const jobs = pendingJobsRef.current
        const results = await Promise.all(
          jobs.map(async (job) => {
            const response = await hostedApi.getJobEvents(selectedProjectId, job.id)
            return [job.id, response.events] as const
          }),
        )
        if (cancelled) {
          return
        }
        setJobEventsById((current) => {
          const next = { ...current }
          for (const [jobId, events] of results) {
            next[jobId] = events
          }
          return next
        })
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(describeError(error))
        }
      }
    }

    void pollJobEvents()
    const interval = window.setInterval(() => {
      void pollJobEvents()
    }, 2000)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [pendingJobIds, selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId || !selectedFilePath || !isPreviewableTextPath(selectedFilePath)) {
      setSelectedFile(null)
      return
    }

    let cancelled = false
    setFileLoading(true)

    void (async () => {
      try {
        const response = await hostedApi.getFileContent(selectedProjectId, selectedFilePath)
        if (cancelled) {
          return
        }
        setSelectedFile(response)
      } catch (error) {
        if (cancelled) {
          return
        }
        if (error instanceof HostedApiError && error.status === 404) {
          setSelectedFile(null)
          await loadProject(selectedProjectId)
          return
        }
        setErrorMessage(describeError(error))
      } finally {
        if (!cancelled) {
          setFileLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [loadProject, selectedFilePath, selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId || pendingJobIds === "") {
      return
    }

    let cancelled = false
    let previousPendingIds = new Set(pendingJobsRef.current.map((job) => job.id))

    const pollJobs = async (): Promise<void> => {
      try {
        const response = await hostedApi.listJobs(selectedProjectId)
        if (cancelled) {
          return
        }

        const nextJobs = response.jobs
        const nextPendingIds = new Set(nextJobs.filter(isPendingJob).map((job) => job.id))
        const completedIds = [...previousPendingIds].filter((jobId) => !nextPendingIds.has(jobId))

        setJobs(nextJobs)
        previousPendingIds = nextPendingIds

        if (completedIds.length > 0) {
          await loadProject(selectedProjectId)
          if (!cancelled) {
            setNoticeMessage("ingest 已完成，页面已刷新。")
          }
        }
      } catch (error) {
        if (!cancelled) {
          setErrorMessage(describeError(error))
        }
      }
    }

    void pollJobs()
    const interval = window.setInterval(() => {
      void pollJobs()
    }, 2000)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [loadProject, pendingJobIds, selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId) {
      return
    }

    let cancelled = false
    const interval = window.setInterval(() => {
      if (document.hidden) {
        return
      }
      if (Date.now() < autoRescanSuppressedUntilRef.current) {
        return
      }
      if (pendingJobsRef.current.length > 0) {
        return
      }

      void (async () => {
        try {
          const response = await hostedApi.listFiles(selectedProjectId, "sources", true)
          if (cancelled) {
            return
          }

          const nextSignature = getSourceSignature(response.files)
          if (!sourceSignatureRef.current) {
            sourceSignatureRef.current = nextSignature
            return
          }
          if (nextSignature === sourceSignatureRef.current) {
            return
          }

          sourceSignatureRef.current = nextSignature
          autoRescanSuppressedUntilRef.current = Date.now() + 12000
          setWorkspaceAction("rescan")
          const jobResponse = await hostedApi.createRescanJob(selectedProjectId)
          if (cancelled) {
            return
          }

          const jobsResponse = await hostedApi.listJobs(selectedProjectId)
          if (cancelled) {
            return
          }

          setJobs(jobsResponse.jobs)
          setNoticeMessage(`检测到源文件变化，已启动 ${jobResponse.job.jobType}。`)
        } catch (error) {
          if (!cancelled) {
            setErrorMessage(describeError(error))
          }
        } finally {
          if (!cancelled) {
            setWorkspaceAction((current) => (current === "rescan" ? null : current))
          }
        }
      })()
    }, 5000)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [pendingJobIds, selectedProjectId])

  useEffect(() => {
    if (!selectedProjectId || !selectedFilePath || !isPreviewableTextPath(selectedFilePath)) {
      return
    }

    let cancelled = false
    const interval = window.setInterval(() => {
      if (document.hidden) {
        return
      }
      if (pendingJobsRef.current.length > 0) {
        return
      }

      void (async () => {
        try {
          const response = await hostedApi.getFileContent(selectedProjectId, selectedFilePath)
          if (cancelled) {
            return
          }
          setSelectedFile((current) => {
            if (
              current &&
              current.path === response.path &&
              current.revision === response.revision &&
              current.content === response.content
            ) {
              return current
            }
            return response
          })
        } catch (error) {
          if (cancelled) {
            return
          }
          if (error instanceof HostedApiError && error.status === 404) {
            await loadProject(selectedProjectId)
            return
          }
          setErrorMessage(describeError(error))
        }
      })()
    }, 5000)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [loadProject, selectedFilePath, selectedProjectId])

  async function handleCreateProject(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const name = createProjectName.trim()
    if (!name) {
      setErrorMessage("请输入工程名。")
      return
    }

    setCreatingProject(true)
    setErrorMessage(null)

    try {
      const response = await hostedApi.createProject(name)
      const projectsResponse = await hostedApi.listProjects()
      setProjects(projectsResponse.projects)
      setCreateProjectName("")
      setCreateDialogOpen(false)
      openProject(response.project.id)
      setNoticeMessage(`已创建工程 ${response.project.name}。`)
    } catch (error) {
      setErrorMessage(describeError(error))
    } finally {
      setCreatingProject(false)
    }
  }

  async function handleDeleteProject(projectId: string, projectName: string): Promise<void> {
    if (!window.confirm(`确认删除工程“${projectName}”？这会移除工程目录、任务和会话记录。`)) {
      return
    }

    setDeletingProjectId(projectId)
    setErrorMessage(null)

    try {
      await hostedApi.deleteProject(projectId)
      const projectsResponse = await hostedApi.listProjects()
      const remainingProjects = projectsResponse.projects
      const nextSelectedProjectId =
        selectedProjectId === projectId
          ? remainingProjects[0]?.id ?? null
          : remainingProjects.some((project) => project.id === selectedProjectId)
            ? selectedProjectId
            : remainingProjects[0]?.id ?? null

      setProjects(remainingProjects)
      setSelectedProjectId(nextSelectedProjectId)
      setFileTree([])
      setSelectedFilePath(null)
      setSelectedFile(null)
      setJobs([])
      setFileFilter("")
      setCreateDialogOpen(false)
      if (remainingProjects.length === 0) {
        setCreateProjectName("")
      }
      setNoticeMessage(`已删除工程 ${projectName}。`)
    } catch (error) {
      setErrorMessage(describeError(error))
    } finally {
      setDeletingProjectId(null)
    }
  }

  async function handleRefreshWorkspace(): Promise<void> {

    setProjectLoading(true)
    setErrorMessage(null)
    try {
      await loadProject(selectedProjectId)
      setNoticeMessage("工作区已刷新。")
    } catch (error) {
      setErrorMessage(describeError(error))
    } finally {
      setProjectLoading(false)
    }
  }

  async function handleRefreshHealth(): Promise<void> {
    try {
      const h = await hostedApi.health()
      setHealth(h)
    } catch {
      // ignore
    }
  }

  async function uploadSelectedFiles(files: UploadFileInput[]): Promise<void> {
    if (!selectedProjectId || files.length === 0) {
      return
    }

    setUploading(true)
    setErrorMessage(null)
    autoRescanSuppressedUntilRef.current = Date.now() + 12000

    try {
      const uploadResponse = await hostedApi.uploadFiles(selectedProjectId, files)
      const uploadedPaths = uploadResponse.uploaded.map((item) => item.path)
      if (uploadedPaths.length > 0) {
        await hostedApi.createIngestJob(selectedProjectId, uploadedPaths)
      }
      const [filesResponse, jobsResponse] = await Promise.all([
        hostedApi.listFiles(selectedProjectId, "all", true),
        hostedApi.listJobs(selectedProjectId),
      ])
      setFileTree(filesResponse.files)
      setJobs(jobsResponse.jobs)
      sourceSignatureRef.current = getSourceSignature(filesResponse.files)
      setMobilePanel("preview")
      setNoticeMessage(`已导入 ${uploadedPaths.length} 个文件，ingest 已启动。`)
    } catch (error) {
      setErrorMessage(describeError(error))
    } finally {
      setUploading(false)
      if (fileInputRef.current) {
        fileInputRef.current.value = ""
      }
      if (directoryInputRef.current) {
        directoryInputRef.current.value = ""
      }
    }
  }

  async function handleUploadFiles(fileList: FileList | null): Promise<void> {
    if (!fileList || fileList.length === 0) {
      return
    }

    await uploadSelectedFiles(Array.from(fileList, buildUploadInput))
  }

  async function handleImportDirectory(): Promise<void> {
    const directoryWindow = typeof window === "undefined" ? null : (window as BrowserDirectoryPickerWindow)
    if (!directoryWindow?.showDirectoryPicker) {
      openPicker(directoryInputRef)
      return
    }

    try {
      const directoryHandle = await directoryWindow.showDirectoryPicker()
      const files = await collectDirectoryUploadInputs(directoryHandle)
      await uploadSelectedFiles(files)
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return
      }
      if (error instanceof TypeError || error instanceof DOMException) {
        openPicker(directoryInputRef)
        return
      }
      setErrorMessage(describeError(error))
    }
  }

  async function handleWorkspaceJob(kind: Exclude<WorkspaceAction, null>): Promise<void> {
    if (!selectedProjectId) {
      return
    }

    setWorkspaceAction(kind)
    setErrorMessage(null)
    autoRescanSuppressedUntilRef.current = Date.now() + 12000

    try {
      if (kind === "rescan") {
        await hostedApi.createRescanJob(selectedProjectId)
      } else {
        await hostedApi.createReindexJob(selectedProjectId)
      }
      const jobsResponse = await hostedApi.listJobs(selectedProjectId)
      setJobs(jobsResponse.jobs)
      setNoticeMessage(kind === "rescan" ? "已启动目录扫描。" : "已启动重建索引。")
    } catch (error) {
      setErrorMessage(describeError(error))
    } finally {
      setWorkspaceAction(null)
    }
  }

  async function handleCreateNote(): Promise<void> {
    if (!selectedProjectId) {
      return
    }

    const title = window.prompt("新页面名称")
    if (!title) {
      return
    }

    const slug = slugifyTitle(title)
    const path = `wiki/notes/${slug || "new-note"}.md`

    try {
      await hostedApi.putFileContent(
        selectedProjectId,
        path,
        `# ${title.trim()}\n\n在这里补充你的协作内容。\n`,
      )
      await loadProject(selectedProjectId)
      setSelectedFilePath(path)
      setMobilePanel("preview")
      setNoticeMessage(`已创建 ${path}。`)
    } catch (error) {
      setErrorMessage(describeError(error))
    }
  }

  function handleSelectFile(path: string): void {
    startTransition(() => {
      setSelectedFilePath(path)
      if (isMobile) {
        setMobilePanel("preview")
      }
    })
  }

  function toggleTheme(): void {
    const nextTheme: HostedTheme =
      theme === "dark" ? "light" : theme === "light" ? "system" : "dark"
    setTheme(nextTheme)
    saveHostedThemePreference(nextTheme)
  }

  const currentFileName =
    selectedFilePath?.split("/")[selectedFilePath.split("/").length - 1] ?? "未选择文件"
  const overviewPath =
    flatFiles.find((node) => !isHostedDirectory(node) && node.path === "wiki/overview.md")?.path ?? null
  const indexPath =
    flatFiles.find((node) => !isHostedDirectory(node) && node.path === "wiki/index.md")?.path ?? null

  if (pageLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-[radial-gradient(circle_at_top,_rgba(120,140,180,0.16),_transparent_45%),linear-gradient(180deg,_rgba(7,11,17,1),_rgba(14,18,24,1))] text-white">
        <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/5 px-5 py-4 backdrop-blur-sm">
          <LoaderCircle className="size-5 animate-spin" />
          <span className="text-sm">正在载入协作工作区…</span>
        </div>
      </div>
    )
  }

  return (
    <div className="relative flex h-full bg-[radial-gradient(circle_at_top_left,_rgba(132,151,192,0.18),_transparent_30%),radial-gradient(circle_at_bottom_right,_rgba(88,102,132,0.16),_transparent_28%),linear-gradient(180deg,_var(--background),_color-mix(in_oklab,_var(--background)_92%,_#0a1020))] text-foreground">
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        multiple
        onChange={(event) => void handleUploadFiles(event.target.files)}
      />
      <input
        ref={directoryInputRef}
        type="file"
        className="hidden"
        multiple
        onChange={(event) => void handleUploadFiles(event.target.files)}
      />

      {projects.length === 0 ? (
        <OnboardingScreen
          createProjectName={createProjectName}
          creatingProject={creatingProject}
          errorMessage={errorMessage}
          onChangeName={setCreateProjectName}
          onSubmit={handleCreateProject}
        />
      ) : (
        <div className="flex h-full min-h-0 w-full">
          <div className="flex min-w-0 flex-1 flex-col">
            <MobileTopBar
              className="md:hidden"
              projectName={selectedProject?.name ?? "LLM Wiki"}
              mobilePanel={mobilePanel}
              pendingJobs={pendingJobs.length}
              onChangePanel={setMobilePanel}
              onOpenImportFiles={() => openPicker(fileInputRef)}
              onOpenImportDirectory={() => void handleImportDirectory()}
              onOpenCreateProject={() => setCreateDialogOpen(true)}
            />

            <div className="hidden min-h-0 flex-1 md:flex">
              <SidebarProvider defaultOpen>
                <Sidebar className="border-r-0 bg-transparent text-sidebar-foreground">
                  <ExplorerSidebar
                    project={selectedProject}
                    projects={projects}
                    selectedProjectId={selectedProjectId}
                    currentUser={currentUser}
                    health={health}
                    theme={theme}
                    projectLoading={projectLoading}
                    deletingProjectId={deletingProjectId}
                    pendingJobs={pendingJobs}
                    pendingJobProgress={pendingJobProgress}
                    totalFileCount={totalFileCount}
                    wikiFileCount={wikiFileCount}
                    sourceFileCount={sourceFileCount}
                    fileFilter={fileFilter}
                    deferredFileFilter={deferredFileFilter}
                    selectedFilePath={selectedFilePath}
                    previewTree={previewTree}
                    uploading={uploading}
                    workspaceAction={workspaceAction}
                    viewMode={viewMode}
                    onChangeFilter={setFileFilter}
                    onSelectFile={handleSelectFile}
                    onDeleteProject={(projectId, projectName) =>
                      void handleDeleteProject(projectId, projectName)
                    }
                    onImportFiles={() => openPicker(fileInputRef)}
                    onImportDirectory={() => void handleImportDirectory()}
                    onRescan={() => void handleWorkspaceJob("rescan")}
                    onReindex={() => void handleWorkspaceJob("reindex")}
                    onSelectProject={openProject}
                    onCreateProject={() => setCreateDialogOpen(true)}
                    onToggleTheme={toggleTheme}
                    onOpenSettings={() => setLlmSettingsOpen(true)}
                    onToggleGraph={() => setViewMode((m) => m === "graph" ? "file" : "graph")}
                  />
                </Sidebar>
                <SidebarInset className="min-w-0">
                  {viewMode === "graph" && selectedProjectId ? (
                    <HostedGraphView
                      projectId={selectedProjectId}
                      onSelectFile={(path) => { setViewMode("file"); handleSelectFile(path) }}
                    />
                  ) : (
                  <PreviewPane
                    project={selectedProject}
                    selectedFilePath={selectedFilePath}
                    selectedFile={selectedFile}
                    currentFileName={currentFileName}
                    fileLoading={fileLoading}
                    projectLoading={projectLoading}
                    projectIsEmpty={projectIsEmpty}
                    fileTree={fileTree}
                    jobs={jobs}
                    pendingJobs={pendingJobs}
                    pendingJobProgress={pendingJobProgress}
                    sourceFileCount={sourceFileCount}
                    overviewPath={overviewPath}
                    indexPath={indexPath}
                    showSidebarTrigger
                    onSelectFile={handleSelectFile}
                    onImportFiles={() => openPicker(fileInputRef)}
                    onImportDirectory={() => void handleImportDirectory()}
                    onRefresh={() => void handleRefreshWorkspace()}
                  />
                  )}
                </SidebarInset>
              </SidebarProvider>
            </div>

            <div className="min-h-0 flex-1 md:hidden">
              {mobilePanel === "projects" ? (
                <MobileProjectsPanel
                  projects={projects}
                  selectedProjectId={selectedProjectId}
                  currentUser={currentUser}
                  deletingProjectId={deletingProjectId}
                  onSelectProject={openProject}
                  onCreateProject={() => setCreateDialogOpen(true)}
                  onDeleteProject={(projectId, projectName) =>
                    void handleDeleteProject(projectId, projectName)
                  }
                />
              ) : mobilePanel === "files" ? (
                <ExplorerSidebar
                  project={selectedProject}
                  projects={projects}
                  selectedProjectId={selectedProjectId}
                  currentUser={currentUser}
                  health={health}
                  theme={theme}
                  projectLoading={projectLoading}
                  deletingProjectId={deletingProjectId}
                  pendingJobs={pendingJobs}
                  pendingJobProgress={pendingJobProgress}
                  totalFileCount={totalFileCount}
                  wikiFileCount={wikiFileCount}
                  sourceFileCount={sourceFileCount}
                  fileFilter={fileFilter}
                  deferredFileFilter={deferredFileFilter}
                  selectedFilePath={selectedFilePath}
                  previewTree={previewTree}
                  uploading={uploading}
                  workspaceAction={workspaceAction}
                  viewMode={viewMode}
                  onChangeFilter={setFileFilter}
                  onSelectFile={handleSelectFile}
                  onDeleteProject={(projectId, projectName) =>
                    void handleDeleteProject(projectId, projectName)
                  }
                  onImportFiles={() => openPicker(fileInputRef)}
                  onImportDirectory={() => void handleImportDirectory()}
                  onRescan={() => void handleWorkspaceJob("rescan")}
                  onReindex={() => void handleWorkspaceJob("reindex")}
                  onSelectProject={openProject}
                  onCreateProject={() => setCreateDialogOpen(true)}
                  onToggleTheme={toggleTheme}
                  onOpenSettings={() => setLlmSettingsOpen(true)}
                  onToggleGraph={() => { setViewMode((m) => m === "graph" ? "file" : "graph"); setMobilePanel("preview") }}
                />
              ) : (
                viewMode === "graph" && selectedProjectId ? (
                  <HostedGraphView
                    projectId={selectedProjectId}
                    onSelectFile={(path) => { setViewMode("file"); handleSelectFile(path); setMobilePanel("preview") }}
                  />
                ) : (
                <PreviewPane
                  project={selectedProject}
                  selectedFilePath={selectedFilePath}
                  selectedFile={selectedFile}
                  currentFileName={currentFileName}
                  fileLoading={fileLoading}
                  projectLoading={projectLoading}
                  projectIsEmpty={projectIsEmpty}
                  fileTree={fileTree}
                  jobs={jobs}
                  pendingJobs={pendingJobs}
                  pendingJobProgress={pendingJobProgress}
                  sourceFileCount={sourceFileCount}
                  overviewPath={overviewPath}
                  indexPath={indexPath}
                  onSelectFile={handleSelectFile}
                  onImportFiles={() => openPicker(fileInputRef)}
                  onImportDirectory={() => void handleImportDirectory()}
                  onRefresh={() => void handleRefreshWorkspace()}
                />
                )
              )}
            </div>
          </div>
        </div>
      )}

      {projects.length > 0 && createDialogOpen ? (
        <CreateProjectOverlay
          createProjectName={createProjectName}
          creatingProject={creatingProject}
          onClose={() => {
            if (projects.length > 0) {
              setCreateDialogOpen(false)
            }
          }}
          onChangeName={setCreateProjectName}
          onSubmit={handleCreateProject}
        />
      ) : null}

      <ToastStack errorMessage={errorMessage} noticeMessage={noticeMessage} />
      {selectedProjectId && <HostedFloatingChat projectId={selectedProjectId} webSearchEnabled={health?.webSearchEnabled ?? false} />}
      <HostedLlmSettingsDialog
        open={llmSettingsOpen}
        onClose={() => setLlmSettingsOpen(false)}
        onSaved={() => void handleRefreshHealth()}
      />
    </div>
  )
}

function OnboardingScreen({
  createProjectName,
  creatingProject,
  errorMessage,
  onChangeName,
  onSubmit,
}: {
  createProjectName: string
  creatingProject: boolean
  errorMessage: string | null
  onChangeName: (value: string) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
}) {
  return (
    <div className="flex h-full w-full items-center justify-center px-6">
      <div className="w-full max-w-5xl overflow-hidden rounded-[32px] border border-white/10 bg-[linear-gradient(135deg,rgba(19,25,35,0.95),rgba(32,38,50,0.9))] text-white shadow-2xl shadow-black/25">
        <div className="grid gap-8 p-8 md:grid-cols-[1.2fr_0.8fr] md:p-12">
          <div className="space-y-6">
            <div className="inline-flex items-center gap-3 rounded-full border border-white/12 bg-white/6 px-4 py-2 text-sm text-white/80">
              <img src={logoImg} alt="LLM Wiki" className="size-7 rounded-[10px]" />
              <span>Hosted Workspace</span>
            </div>
            <div className="space-y-4">
              <h1 className="max-w-xl text-4xl font-semibold tracking-tight text-white md:text-5xl">
                先创建一个工程，再进入类 Obsidian 的协作工作区。
              </h1>
              <p className="max-w-2xl text-sm leading-6 text-white/72 md:text-base">
                左侧是目录树，右侧是文件预览。导入文件或目录后会自动启动 ingest，完成后页面会自动刷新。
              </p>
            </div>
            <div className="grid gap-3 text-sm text-white/80 md:grid-cols-3">
              <FeatureCard title="目录树导航" description="持续保留项目层级和文件入口。" />
              <FeatureCard title="预览优先" description="Markdown、代码和文本直接在右侧阅读。" />
              <FeatureCard title="自动 ingest" description="导入后自动索引并更新知识库。" />
            </div>
          </div>

          <form
            onSubmit={(event) => void onSubmit(event)}
            className="rounded-[28px] border border-white/10 bg-black/20 p-6 backdrop-blur-sm"
          >
            <div className="mb-6">
              <div className="text-sm font-medium text-white/82">创建工程</div>
              <p className="mt-2 text-sm leading-6 text-white/60">
                当前 hosted 模式下目录由服务端自动分配，先输入工程名即可。
              </p>
            </div>

            <label className="mb-3 block text-xs uppercase tracking-[0.24em] text-white/45">
              Project Name
            </label>
            <Input
              value={createProjectName}
              autoFocus
              onChange={(event) => onChangeName(event.target.value)}
              placeholder="例如：AI Agent 协作库"
              className="h-12 border-white/12 bg-white/8 text-white placeholder:text-white/35"
            />

            {errorMessage ? (
              <div className="mt-4 rounded-2xl border border-red-400/25 bg-red-500/10 px-4 py-3 text-sm text-red-100">
                {errorMessage}
              </div>
            ) : null}

            <Button
              type="submit"
              size="lg"
              className="mt-6 h-11 w-full rounded-2xl bg-white text-slate-950 hover:bg-white/90"
            >
              {creatingProject ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}
              创建并进入工程
            </Button>
          </form>
        </div>
      </div>
    </div>
  )
}

function FeatureCard({ title, description }: { title: string; description: string }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/6 p-4">
      <div className="text-sm font-medium text-white">{title}</div>
      <p className="mt-2 text-sm leading-6 text-white/60">{description}</p>
    </div>
  )
}

function CreateProjectOverlay({
  createProjectName,
  creatingProject,
  onClose,
  onChangeName,
  onSubmit,
}: {
  createProjectName: string
  creatingProject: boolean
  onClose: () => void
  onChangeName: (value: string) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
}) {
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/45 p-5 backdrop-blur-sm">
      <form
        onSubmit={(event) => void onSubmit(event)}
        className="w-full max-w-md rounded-[28px] border border-border/70 bg-background/96 p-6 shadow-2xl"
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <div className="text-lg font-semibold">新建工程</div>
            <p className="mt-1 text-sm text-muted-foreground">创建后立即进入工作区。</p>
          </div>
          <Button type="button" variant="ghost" size="icon-sm" onClick={onClose}>
            <span className="text-lg leading-none">×</span>
          </Button>
        </div>

        <Input
          autoFocus
          value={createProjectName}
          onChange={(event) => onChangeName(event.target.value)}
          placeholder="输入工程名"
          className="h-11"
        />

        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button type="submit">
            {creatingProject ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}
            创建工程
          </Button>
        </div>
      </form>
    </div>
  )
}

function ProjectRail({
  theme,
  health,
  currentUser,
  projects,
  selectedProjectId,
  projectLoading,
  onSelectProject,
  onCreateProject,
  onToggleTheme,
}: {
  theme: HostedTheme
  health: HealthResponse | null
  currentUser: UserSummary | null
  projects: ProjectSummary[]
  selectedProjectId: string | null
  projectLoading: boolean
  onSelectProject: (projectId: string) => void
  onCreateProject: () => void
  onToggleTheme: () => void
}) {
  const indicatorTone =
    projectLoading ? "bg-amber-400" : health?.ok ? "bg-emerald-400" : "bg-red-500"

  return (
    <div className="flex h-full w-[88px] flex-col items-center border-r border-border/70 bg-[linear-gradient(180deg,rgba(9,12,17,0.92),rgba(12,18,26,0.82))] px-3 py-4 text-white">
      <div className="mb-4 flex size-12 items-center justify-center rounded-[18px] border border-white/10 bg-white/8 shadow-lg shadow-black/20">
        <img src={logoImg} alt="LLM Wiki" className="size-9 rounded-[12px]" />
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col items-center gap-3 px-1">
          {projects.map((project) => {
            const isActive = project.id === selectedProjectId
            return (
              <button
                key={project.id}
                type="button"
                onClick={() => onSelectProject(project.id)}
                className={cn(
                  "group flex size-12 items-center justify-center rounded-[16px] border text-sm font-semibold transition-all",
                  isActive
                    ? "border-white/30 bg-white text-slate-950 shadow-lg shadow-black/15"
                    : "border-white/10 bg-white/6 text-white/80 hover:bg-white/12",
                )}
                title={project.name}
              >
                <span className="truncate">{project.name.slice(0, 1).toUpperCase()}</span>
              </button>
            )
          })}
        </div>
      </ScrollArea>

      <div className="mt-4 flex flex-col items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="rounded-[16px] border border-white/10 bg-white/6 text-white hover:bg-white/12"
          onClick={onCreateProject}
        >
          <Plus className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-[16px] border border-white/10 bg-white/6 text-white hover:bg-white/12"
          onClick={onToggleTheme}
          title={`切换主题（当前：${theme}）`}
        >
          {theme === "dark" ? <Moon className="size-4" /> : theme === "light" ? <Sun className="size-4" /> : <RefreshCcw className="size-4" />}
        </Button>
        <div className={cn("mt-1 size-2.5 rounded-full", indicatorTone)} title={health?.service ?? "service"} />
        <div className="max-w-full truncate text-[11px] text-white/45">{currentUser?.name ?? "Demo"}</div>
      </div>
    </div>
  )
}

function MobileTopBar({
  className,
  projectName,
  mobilePanel,
  pendingJobs,
  onChangePanel,
  onOpenImportFiles,
  onOpenImportDirectory,
  onOpenCreateProject,
}: {
  className?: string
  projectName: string
  mobilePanel: MobilePanel
  pendingJobs: number
  onChangePanel: (value: MobilePanel) => void
  onOpenImportFiles: () => void
  onOpenImportDirectory: () => void
  onOpenCreateProject: () => void
}) {
  return (
    <div className={cn("border-b border-border/70 bg-background/85 px-4 py-3 backdrop-blur-sm", className)}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-base font-semibold">{projectName}</div>
          <div className="text-xs text-muted-foreground">
            {pendingJobs > 0 ? `处理中 ${pendingJobs} 项` : "移动端工作区"}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="icon-sm" onClick={onOpenImportFiles}>
            <Upload className="size-3.5" />
          </Button>
          <Button variant="outline" size="icon-sm" onClick={onOpenImportDirectory}>
            <FolderOpen className="size-3.5" />
          </Button>
          <Button variant="outline" size="icon-sm" onClick={onOpenCreateProject}>
            <Plus className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 rounded-2xl bg-muted/80 p-1">
        {[
          { id: "projects", label: "工程" },
          { id: "files", label: "目录" },
          { id: "preview", label: "预览" },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onChangePanel(item.id as MobilePanel)}
            className={cn(
              "rounded-xl px-3 py-2 text-sm font-medium transition-colors",
              mobilePanel === item.id
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function MobileProjectsPanel({
  projects,
  selectedProjectId,
  currentUser,
  deletingProjectId,
  onSelectProject,
  onCreateProject,
  onDeleteProject,
}: {
  projects: ProjectSummary[]
  selectedProjectId: string | null
  currentUser: UserSummary | null
  deletingProjectId: string | null
  onSelectProject: (projectId: string) => void
  onCreateProject: () => void
  onDeleteProject: (projectId: string, projectName: string) => void
}) {
  return (
    <ScrollArea className="h-full">
      <div className="space-y-3 p-4">
        <div className="rounded-[24px] border border-border/70 bg-card/75 p-4">
          <div className="text-sm font-medium">{currentUser?.name ?? "Demo User"}</div>
          <div className="mt-1 text-sm text-muted-foreground">{projects.length} 个工程</div>
          <Button className="mt-4 w-full" onClick={onCreateProject}>
            <Plus className="size-4" />
            新建工程
          </Button>
        </div>

        {projects.map((project) => (
          <div
            key={project.id}
            className={cn(
              "rounded-[24px] border p-4 transition-colors",
              project.id === selectedProjectId
                ? "border-primary/30 bg-primary/8"
                : "border-border/70 bg-card/65",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <button
                type="button"
                onClick={() => onSelectProject(project.id)}
                className="min-w-0 flex-1 text-left"
              >
                <div className="text-sm font-medium">{project.name}</div>
                <div className="mt-1 text-xs text-muted-foreground">{project.workspacePath}</div>
                <div className="mt-2 text-xs text-muted-foreground">
                  更新于 {formatTimestamp(project.updatedAt)}
                </div>
              </button>
              <Button
                type="button"
                variant="destructive"
                size="icon-sm"
                disabled={deletingProjectId === project.id}
                onClick={() => onDeleteProject(project.id, project.name)}
              >
                {deletingProjectId === project.id ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Trash2 className="size-3.5" />
                )}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </ScrollArea>
  )
}

function ExplorerSidebar({
  project,
  projects,
  selectedProjectId,
  currentUser,
  health,
  theme,
  projectLoading,
  deletingProjectId,
  pendingJobs,
  pendingJobProgress,
  totalFileCount,
  wikiFileCount,
  sourceFileCount,
  fileFilter,
  deferredFileFilter,
  selectedFilePath,
  previewTree,
  uploading,
  workspaceAction,
  viewMode,
  onChangeFilter,
  onSelectFile,
  onDeleteProject,
  onImportFiles,
  onImportDirectory,
  onRescan,
  onReindex,
  onSelectProject,
  onCreateProject,
  onToggleTheme,
  onOpenSettings,
  onToggleGraph,
}: {
  project: ProjectSummary | null
  projects: ProjectSummary[]
  selectedProjectId: string | null
  currentUser: UserSummary | null
  health: HealthResponse | null
  theme: HostedTheme
  projectLoading: boolean
  deletingProjectId: string | null
  pendingJobs: JobSummary[]
  pendingJobProgress: HostedJobProgress[]
  totalFileCount: number
  wikiFileCount: number
  sourceFileCount: number
  fileFilter: string
  deferredFileFilter: string
  selectedFilePath: string | null
  previewTree: FileTreeViewNode[]
  uploading: boolean
  workspaceAction: WorkspaceAction
  viewMode: ViewMode
  onChangeFilter: (value: string) => void
  onSelectFile: (path: string) => void
  onDeleteProject: (projectId: string, projectName: string) => void
  onImportFiles: () => void
  onImportDirectory: () => void
  onRescan: () => void
  onReindex: () => void
  onSelectProject: (projectId: string) => void
  onCreateProject: () => void
  onToggleTheme: () => void
  onOpenSettings: () => void
  onToggleGraph: () => void
}) {
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [sidebarTab, setSidebarTab] = useState<"files" | "knowledge">("files")
  const indicatorTone = projectLoading ? "bg-amber-400" : health?.ok ? "bg-emerald-400" : "bg-red-500"

  return (
    <div className="flex h-full min-w-0 flex-col border-r border-border/70 bg-card/60 backdrop-blur-sm">

      {/* Project switcher at top */}
      <div className="relative border-b border-border/70 px-3 py-3">
        <button
          type="button"
          onClick={() => setSwitcherOpen((v) => !v)}
          className="flex w-full items-center gap-2.5 rounded-xl border border-border/70 bg-background/70 px-3 py-2.5 text-left transition-colors hover:bg-background/90"
        >
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/10 text-sm font-bold">
            {project?.name.slice(0, 1).toUpperCase() ?? "?"}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{project?.name ?? "选择工程"}</div>
            <div className="truncate text-[11px] text-muted-foreground">
              {projects.length} 个工程
            </div>
          </div>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
        </button>

        {switcherOpen ? (
          <div className="absolute left-3 right-3 top-full z-50 mt-1 overflow-hidden rounded-xl border border-border/70 bg-popover shadow-lg">
            <div className="max-h-60 overflow-y-auto py-1">
              {projects.map((p) => (
                <div key={p.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectProject(p.id)
                      setSwitcherOpen(false)
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-2 pr-8 text-left text-sm hover:bg-muted/60"
                  >
                    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/10 text-xs font-bold">
                      {p.name.slice(0, 1).toUpperCase()}
                    </div>
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {p.id === selectedProjectId ? <Check className="size-3.5 text-primary" /> : null}
                  </button>
                  <button
                    type="button"
                    disabled={deletingProjectId === p.id}
                    onClick={(e) => {
                      e.stopPropagation()
                      onDeleteProject(p.id, p.name)
                      setSwitcherOpen(false)
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                    title="删除工程"
                  >
                    {deletingProjectId === p.id ? (
                      <LoaderCircle className="size-3 animate-spin" />
                    ) : (
                      <Trash2 className="size-3" />
                    )}
                  </button>
                </div>
              ))}
            </div>
            <div className="border-t border-border/50 p-1">
              <button
                type="button"
                onClick={() => {
                  onCreateProject()
                  setSwitcherOpen(false)
                }}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-muted/60"
              >
                <Plus className="size-4" />
                新建工程
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Tab toggle: Files | Knowledge */}
      <div className="flex border-b border-border/70">
        <button
          type="button"
          onClick={() => setSidebarTab("files")}
          className={cn(
            "flex-1 py-2 text-xs font-medium transition-colors",
            sidebarTab === "files"
              ? "border-b-2 border-primary text-primary"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          文件
        </button>
        <button
          type="button"
          onClick={() => setSidebarTab("knowledge")}
          className={cn(
            "flex-1 py-2 text-xs font-medium transition-colors",
            sidebarTab === "knowledge"
              ? "border-b-2 border-primary text-primary"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          知识
        </button>
      </div>

      {sidebarTab === "files" ? (
        <>
      {/* Stats + actions + search */}
      <div className="border-b border-border/70 px-4 py-4">
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <StatPill label="总文件" value={totalFileCount} />
          <StatPill label="Wiki" value={wikiFileCount} />
          <StatPill label="Sources" value={sourceFileCount} />
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2">
          <ActionButton onClick={onImportFiles} busy={uploading} icon={<Upload className="size-3.5" />}>
            导入文件
          </ActionButton>
          <ActionButton onClick={onImportDirectory} busy={uploading} icon={<FolderOpen className="size-3.5" />}>
            导入目录
          </ActionButton>
          <ActionButton
            onClick={onRescan}
            busy={workspaceAction === "rescan"}
            icon={<FolderSync className="size-3.5" />}
          >
            扫描变化
          </ActionButton>
          <ActionButton
            onClick={onReindex}
            busy={workspaceAction === "reindex"}
            icon={<ArrowUpRight className="size-3.5" />}
          >
            重建索引
          </ActionButton>
        </div>

        <div className="relative mt-4">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={fileFilter}
            onChange={(event) => onChangeFilter(event.target.value)}
            placeholder="筛选目录树"
            className="pl-8"
          />
        </div>

        {pendingJobs.length > 0 ? (
          <div className="mt-3 space-y-2">
            <div className="rounded-2xl border border-amber-500/20 bg-amber-500/8 px-3 py-2 text-xs text-amber-700 dark:text-amber-200">
              正在处理 {pendingJobs.length} 个任务，完成后会自动刷新。
            </div>
            {pendingJobProgress.map((progress) => (
              <JobProgressCard key={progress.jobId} progress={progress} compact />
            ))}
          </div>
        ) : null}
      </div>

      {/* File tree */}
      <div className="min-h-0 flex-1">
        <FileTreeView
          nodes={previewTree}
          selectedPath={selectedFilePath}
          onSelect={onSelectFile}
          filterQuery={deferredFileFilter}
          initialExpandedDepth={2}
          emptyState="目录为空。先导入文件或目录。"
        />
      </div>
        </>
      ) : (
        /* Knowledge panel */
        <div className="min-h-0 flex-1 overflow-hidden">
          {selectedProjectId ? (
            <KnowledgePanel
              projectId={selectedProjectId}
              onSelectFile={onSelectFile}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              请先选择工程
            </div>
          )}
        </div>
      )}

      {/* User info at bottom */}
      <div className="border-t border-border/70 px-3 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-sm font-semibold">
            {(currentUser?.name ?? "D").slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{currentUser?.name ?? "Demo User"}</div>
            <div className="flex items-center gap-1.5">
              <div className={cn("size-1.5 rounded-full", indicatorTone)} />
              <span className="truncate text-[11px] text-muted-foreground">
                {currentUser?.email ?? "demo@llm-wiki.local"}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onToggleTheme}
            title={`切换主题（当前：${theme}）`}
            className="shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            {theme === "dark" ? <Moon className="size-4" /> : theme === "light" ? <Sun className="size-4" /> : <RefreshCcw className="size-4" />}
          </button>
          <button
            type="button"
            onClick={onOpenSettings}
            title="LLM 配置"
            className="shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <Settings className="size-4" />
          </button>
          <button
            type="button"
            onClick={onToggleGraph}
            title={viewMode === "graph" ? "返回文件视图" : "知识图谱"}
            className={cn(
              "shrink-0 rounded-lg p-1.5 transition-colors hover:bg-muted/60 hover:text-foreground",
              viewMode === "graph" ? "text-primary" : "text-muted-foreground",
            )}
          >
            <Network className="size-4" />
          </button>
        </div>
      </div>
    </div>
  )
}


const NODE_TYPE_LABELS: Record<string, string> = {
  entity: "实体",
  concept: "概念",
  source: "来源",
  query: "查询",
  synthesis: "综合",
  overview: "概览",
  comparison: "对比",
  finding: "发现",
  thesis: "论点",
  methodology: "方法",
  other: "其他",
}

const NODE_TYPE_ORDER = ["overview", "entity", "concept", "source", "synthesis", "finding", "query", "comparison", "thesis", "methodology", "other"]

const NODE_TYPE_COLORS: Record<string, string> = {
  entity: "#60a5fa",
  concept: "#c084fc",
  source: "#fb923c",
  query: "#4ade80",
  synthesis: "#f87171",
  overview: "#facc15",
  comparison: "#2dd4bf",
  finding: "#a855f7",
  thesis: "#f43f5e",
  methodology: "#14b8a6",
  other: "#94a3b8",
}

function KnowledgePanel({
  projectId,
  onSelectFile,
}: {
  projectId: string
  onSelectFile: (path: string) => void
}) {
  const [nodes, setNodes] = useState<ApiGraphNode[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  useEffect(() => {
    setLoading(true)
    setError(null)
    hostedApi.graphProject(projectId, { limit: 500 })
      .then((res) => setNodes(res.nodes))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "加载失败"))
      .finally(() => setLoading(false))
  }, [projectId])

  const grouped = useMemo(() => {
    const map = new Map<string, ApiGraphNode[]>()
    for (const n of nodes) {
      const type = n.nodeType
      if (!map.has(type)) map.set(type, [])
      map.get(type)!.push(n)
    }
    // Sort each group by label
    for (const [, arr] of map) arr.sort((a, b) => a.label.localeCompare(b.label))
    // Return in priority order
    const result: Array<{ type: string; items: ApiGraphNode[] }> = []
    for (const type of NODE_TYPE_ORDER) {
      if (map.has(type)) result.push({ type, items: map.get(type)! })
    }
    for (const [type, items] of map) {
      if (!NODE_TYPE_ORDER.includes(type)) result.push({ type, items })
    }
    return result
  }, [nodes])

  const toggleCollapsed = (type: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  if (loading) {
    return (
      <div className="flex h-32 items-center justify-center">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (error) {
    return <div className="px-4 py-3 text-xs text-destructive">{error}</div>
  }

  if (nodes.length === 0) {
    return (
      <div className="px-4 py-3 text-xs text-muted-foreground">暂无知识节点，请先索引文件</div>
    )
  }

  return (
    <div className="h-full overflow-y-auto">
      {grouped.map(({ type, items }) => {
        const isCollapsed = collapsed.has(type)
        const color = NODE_TYPE_COLORS[type] ?? "#94a3b8"
        const label = NODE_TYPE_LABELS[type] ?? type
        return (
          <div key={type} className="border-b border-border/40 last:border-0">
            <button
              type="button"
              onClick={() => toggleCollapsed(type)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium hover:bg-muted/40"
            >
              {isCollapsed
                ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                : <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />}
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: color }}
              />
              <span className="flex-1">{label}</span>
              <span className="ml-auto text-muted-foreground">{items.length}</span>
            </button>
            {!isCollapsed && (
              <div className="pb-1">
                {items.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => onSelectFile(node.path)}
                    className="flex w-full items-center gap-2 px-6 py-1 text-left text-xs hover:bg-muted/40 hover:text-foreground text-muted-foreground"
                    title={node.path}
                  >
                    <span className="truncate">{node.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}


function StatPill({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl border border-border/70 bg-background/65 px-2 py-2">
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-1 text-sm font-semibold">{value}</div>
    </div>
  )
}

function ActionButton({
  children,
  icon,
  busy = false,
  onClick,
}: {
  children: string
  icon: ReactNode
  busy?: boolean
  onClick: () => void
}) {
  return (
    <Button type="button" variant="outline" onClick={onClick} disabled={busy}>
      {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : icon}
      {children}
    </Button>
  )
}

function JobProgressCard({
  progress,
  compact = false,
}: {
  progress: HostedJobProgress
  compact?: boolean
}) {
  return (
    <div
      className={cn(
        "rounded-2xl border border-amber-500/20 bg-amber-500/8",
        compact ? "px-3 py-2" : "px-4 py-3",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-100">
            {progress.label}
          </div>
          <div className="mt-1 truncate text-xs text-amber-700/90 dark:text-amber-200">
            {progress.detail}
          </div>
        </div>
        <div className="shrink-0 text-right text-xs text-amber-800 dark:text-amber-100">
          {progress.percent !== null
            ? `${progress.percent}%`
            : progress.status === "queued"
              ? "排队中"
              : "进行中"}
        </div>
      </div>
      {progress.percent !== null ? (
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-amber-950/10 dark:bg-amber-50/10">
          <div
            className="h-full rounded-full bg-amber-500 transition-[width]"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
      ) : null}
    </div>
  )
}

function HostedFrontmatterPanel({
  data,
  fileTree,
  currentFilePath,
  onSelectFile,
}: {
  data: Record<string, FrontmatterValue>
  fileTree: FileNode[]
  currentFilePath: string
  onSelectFile: (path: string) => void
}) {
  const title = stringFrontmatterValue(data.title)
  const type = stringFrontmatterValue(data.type)
  const created = stringFrontmatterValue(data.created)
  const updated = stringFrontmatterValue(data.updated)
  const tags = arrayFrontmatterValue(data.tags)
  const related = arrayFrontmatterValue(data.related)
  const sources = arrayFrontmatterValue(data.sources)
  const extras = Object.entries(data).filter(([key, value]) => {
    if (["title", "type", "created", "updated", "tags", "related", "sources"].includes(key)) {
      return false
    }
    if (Array.isArray(value)) {
      return value.length > 0
    }
    return String(value).trim() !== ""
  })

  return (
    <section className="mb-6 rounded-[24px] border border-border/70 bg-card/75 p-4 shadow-sm">
      <div className="flex flex-wrap items-start gap-3">
        {type ? (
          <span className="rounded-full border border-border/70 bg-background px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {type}
          </span>
        ) : null}
        {title ? <div className="min-w-0 text-base font-semibold">{title}</div> : null}
      </div>

      <div className="mt-3 flex flex-wrap gap-3 text-xs text-muted-foreground">
        {created ? (
          <span className="inline-flex items-center gap-1">
            <Calendar className="size-3.5" />
            创建 {created}
          </span>
        ) : null}
        {updated ? (
          <span className="inline-flex items-center gap-1">
            <RefreshCcw className="size-3.5" />
            更新 {updated}
          </span>
        ) : null}
      </div>

      {tags.length > 0 ? (
        <div className="mt-4">
          <div className="mb-2 text-xs font-medium text-muted-foreground">Tags</div>
          <div className="flex flex-wrap gap-2">
            {tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-2.5 py-1 text-xs"
              >
                <Tag className="size-3.5 text-muted-foreground" />
                {tag}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {sources.length > 0 ? (
        <div className="mt-4">
          <div className="mb-2 text-xs font-medium text-muted-foreground">Sources</div>
          <div className="flex flex-wrap gap-2">
            {sources.map((source) => {
              const targetPath = resolveHostedSourceReference(fileTree, source)
              const { label } = unwrapHostedWikilink(source)
              return (
                <button
                  key={source}
                  type="button"
                  onClick={() => {
                    if (targetPath) {
                      onSelectFile(targetPath)
                    }
                  }}
                  disabled={!targetPath}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs transition-colors",
                    targetPath
                      ? "border-border/70 bg-background hover:border-primary/50 hover:bg-primary/10"
                      : "border-dashed border-border/70 bg-muted/30 text-muted-foreground",
                  )}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {related.length > 0 ? (
        <div className="mt-4">
          <div className="mb-2 text-xs font-medium text-muted-foreground">Related</div>
          <div className="flex flex-wrap gap-2">
            {related.map((entry) => {
              const targetPath = resolveHostedRelatedReference(fileTree, currentFilePath, entry)
              const { label } = unwrapHostedWikilink(entry)
              return (
                <button
                  key={entry}
                  type="button"
                  onClick={() => {
                    if (targetPath) {
                      onSelectFile(targetPath)
                    }
                  }}
                  disabled={!targetPath}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs transition-colors",
                    targetPath
                      ? "border-border/70 bg-background hover:border-primary/50 hover:bg-primary/10"
                      : "border-dashed border-border/70 bg-muted/30 text-muted-foreground",
                  )}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {extras.length > 0 ? (
        <div className="mt-4 rounded-2xl border border-border/60 bg-background/70 p-3 text-xs">
          <div className="mb-2 font-medium text-muted-foreground">More</div>
          <div className="space-y-1">
            {extras.map(([key, value]) => (
              <div key={key} className="flex flex-wrap gap-2">
                <span className="font-mono text-muted-foreground">{key}:</span>
                <span>{Array.isArray(value) ? value.join(", ") : String(value)}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  )
}

function PreviewPane({
  project,
  selectedFilePath,
  selectedFile,
  currentFileName,
  fileLoading,
  projectLoading,
  projectIsEmpty,
  fileTree,
  jobs,
  pendingJobs,
  pendingJobProgress,
  sourceFileCount,
  overviewPath,
  indexPath,
  showSidebarTrigger = false,
  onSelectFile,
  onImportFiles,
  onImportDirectory,
  onRefresh,
}: {
  project: ProjectSummary | null
  selectedFilePath: string | null
  selectedFile: FileContentResponse | null
  currentFileName: string
  fileLoading: boolean
  projectLoading: boolean
  projectIsEmpty: boolean
  fileTree: FileNode[]
  jobs: JobSummary[]
  pendingJobs: JobSummary[]
  pendingJobProgress: HostedJobProgress[]
  sourceFileCount: number
  overviewPath: string | null
  indexPath: string | null
  showSidebarTrigger?: boolean
  onSelectFile: (path: string) => void
  onImportFiles: () => void
  onImportDirectory: () => void
  onRefresh: () => void
}) {
  const [jobsOpen, setJobsOpen] = useState(false)
  const recentJobs = jobs.slice(0, 8)
  const statusLabel =
    pendingJobs.length > 0 ? `处理中 ${pendingJobs.length} 项` : sourceFileCount > 0 ? "已接入源文件" : "等待导入"
  const parsedMarkdown = useMemo(
    () => (selectedFile ? parseFrontmatter(selectedFile.content) : { frontmatter: null, body: "", rawBlock: "" }),
    [selectedFile],
  )
  const renderedMarkdown = useMemo(
    () => transformWikilinks(transformImageEmbeds(parsedMarkdown.body)),
    [parsedMarkdown.body],
  )

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="relative z-10 border-b border-border/70 bg-background/82 px-4 py-3 backdrop-blur-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <Breadcrumb>
              <BreadcrumbList>
                {showSidebarTrigger ? (
                  <>
                    <BreadcrumbItem>
                      <SidebarTrigger className="-ml-1 mr-1" />
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                  </>
                ) : null}
                <BreadcrumbItem>
                  <BreadcrumbPage>{project?.name ?? "未选择工程"}</BreadcrumbPage>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbPage className="truncate">{currentFileName}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            <div className="mt-1 truncate text-lg font-semibold">{selectedFilePath ?? "知识库预览"}</div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {overviewPath ? (
              <Button variant="outline" size="sm" onClick={() => onSelectFile(overviewPath)}>
                Overview
              </Button>
            ) : null}
            {indexPath ? (
              <Button variant="outline" size="sm" onClick={() => onSelectFile(indexPath)}>
                Index
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={onRefresh}>
              <RefreshCcw className="size-3.5" />
              刷新
            </Button>
            <div className="rounded-full border border-border/70 bg-card/70 px-3 py-1 text-xs text-muted-foreground">
              {statusLabel}
            </div>
            <div className="relative">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setJobsOpen((v) => !v)}
                className={cn(pendingJobs.length > 0 && "border-amber-500/50 text-amber-700 dark:text-amber-300")}
              >
                <Clock className="size-3.5" />
                任务
                {pendingJobs.length > 0 ? (
                  <span className="ml-1 rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                    {pendingJobs.length}
                  </span>
                ) : null}
              </Button>

              {jobsOpen ? (
                <div className="absolute right-0 top-full z-50 mt-1 w-72 overflow-hidden rounded-xl border border-border/70 bg-popover shadow-lg">
                  <div className="border-b border-border/50 px-3 py-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Recent Jobs
                    </span>
                  </div>
                  <div className="max-h-72 overflow-y-auto">
                    {recentJobs.length === 0 ? (
                      <div className="px-3 py-4 text-center text-xs text-muted-foreground">暂无任务记录。</div>
                    ) : (
                      <div className="p-2 space-y-1.5">
                        {recentJobs.map((job) => (
                          <div
                            key={job.id}
                            className="rounded-lg border border-border/60 bg-background/70 px-3 py-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-sm font-medium capitalize">{job.jobType}</span>
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-[11px] font-medium uppercase",
                                  job.status === "succeeded"
                                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                    : job.status === "failed"
                                      ? "bg-red-500/12 text-red-700 dark:text-red-300"
                                      : "bg-amber-500/12 text-amber-700 dark:text-amber-300",
                                )}
                              >
                                {job.status}
                              </span>
                            </div>
                            <div className="mt-1 text-[11px] text-muted-foreground">
                              {formatTimestamp(job.createdAt)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {projectLoading ? (
          <CenteredState
            icon={<LoaderCircle className="size-5 animate-spin" />}
            title="正在载入工程"
            description="项目目录和知识文件正在同步。"
          />
        ) : projectIsEmpty && !selectedFilePath ? (
          <CenteredState
            icon={<FolderOpen className="size-5" />}
            title="这个工程还是空的"
            description="右侧会在 ingest 后展示 overview、index 和其它 wiki 页面。先导入文件或目录。"
            actions={
              <>
                <Button onClick={onImportFiles}>
                  <Upload className="size-4" />
                  导入文件
                </Button>
                <Button variant="outline" onClick={onImportDirectory}>
                  <FolderOpen className="size-4" />
                  导入目录
                </Button>
              </>
            }
          />
        ) : !selectedFilePath ? (
          <CenteredState
            icon={<Search className="size-5" />}
            title="从左侧目录树选择文件"
            description="这里会展示 Markdown、代码或文本内容的预览。"
          />
        ) : fileLoading ? (
          <CenteredState
            icon={<LoaderCircle className="size-5 animate-spin" />}
            title="正在读取文件"
            description="预览内容马上出现。"
          />
        ) : !selectedFile ? (
          <CenteredState
            icon={<FolderOpen className="size-5" />}
            title="当前文件不可直接预览"
            description="可以改选 Markdown、代码或文本文件，或者等待 ingest 生成 wiki 页面。"
          />
        ) : (
          <ScrollArea className="h-full">
            <div className="mx-auto w-full max-w-5xl px-4 py-6 md:px-8">
              {pendingJobProgress.length > 0 ? (
                <div className="mb-4 space-y-2">
                  {pendingJobProgress.map((progress) => (
                    <JobProgressCard key={progress.jobId} progress={progress} />
                  ))}
                </div>
              ) : null}
              <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="rounded-full border border-border/70 bg-card/65 px-2.5 py-1">
                  {isMarkdownPath(selectedFile.path) ? "Markdown" : "Text"}
                </span>
                <span>{selectedFile.path}</span>
                <span>revision {selectedFile.revision}</span>
              </div>
              {isMarkdownPath(selectedFile.path) ? (
                <article className="hosted-markdown">
                  {parsedMarkdown.frontmatter ? (
                    <HostedFrontmatterPanel
                      data={parsedMarkdown.frontmatter}
                      fileTree={fileTree}
                      currentFilePath={selectedFile.path}
                      onSelectFile={onSelectFile}
                    />
                  ) : null}
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      a: ({ href, children, ...props }) => {
                        const value = typeof href === "string" ? href : ""
                        const targetPath = value
                          ? resolveHostedMarkdownLink(fileTree, selectedFile.path, value)
                          : null
                        return (
                          <a
                            href={value || undefined}
                            onClick={(event) => {
                              if (!targetPath) {
                                return
                              }
                              event.preventDefault()
                              onSelectFile(targetPath)
                            }}
                            className={cn(
                              "underline underline-offset-2",
                              targetPath
                                ? "cursor-pointer text-primary decoration-primary/40"
                                : "text-primary",
                            )}
                            {...props}
                          >
                            {children}
                          </a>
                        )
                      },
                    }}
                  >
                    {renderedMarkdown}
                  </ReactMarkdown>
                </article>
              ) : (
                <pre className="overflow-x-auto rounded-[24px] border border-border/70 bg-card/70 p-5 text-sm leading-6 whitespace-pre-wrap">
                  {selectedFile.content}
                </pre>
              )}
            </div>
          </ScrollArea>
        )}
      </div>
    </div>
  )
}

function CenteredState({
  icon,
  title,
  description,
  actions,
}: {
  icon: ReactNode
  title: string
  description: string
  actions?: ReactNode
}) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-xl rounded-[28px] border border-border/70 bg-card/68 px-6 py-8 text-center shadow-sm backdrop-blur-sm">
        <div className="mx-auto flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-background/75">
          {icon}
        </div>
        <h2 className="mt-4 text-xl font-semibold">{title}</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{description}</p>
        {actions ? <div className="mt-5 flex flex-wrap items-center justify-center gap-3">{actions}</div> : null}
      </div>
    </div>
  )
}

function ToastStack({
  errorMessage,
  noticeMessage,
}: {
  errorMessage: string | null
  noticeMessage: string | null
}) {
  return (
    <div className="pointer-events-none absolute bottom-4 right-4 z-30 flex max-w-sm flex-col gap-2">
      {errorMessage ? (
        <div className="rounded-2xl border border-red-500/20 bg-red-500/92 px-4 py-3 text-sm text-white shadow-lg shadow-red-950/20">
          {errorMessage}
        </div>
      ) : null}
      {noticeMessage ? (
        <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/95 px-4 py-3 text-sm text-white shadow-lg shadow-emerald-950/20">
          {noticeMessage}
        </div>
      ) : null}
    </div>
  )
}
