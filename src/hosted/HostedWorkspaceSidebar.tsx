import { useEffect, useMemo, useState } from "react"
import type { LucideIcon } from "lucide-react"
import {
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  GitMerge,
  Globe,
  HelpCircle,
  Layout,
  Lightbulb,
  LoaderCircle,
  Plus,
  Search,
  Target,
  TrendingUp,
  Upload,
  Users,
} from "lucide-react"

import { FileTreeView, type FileTreeViewNode } from "@/components/layout/file-tree-view"
import { SidebarTabs } from "@/components/layout/sidebar-tabs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { inferWikiTypeFromPath, wikiTypeLabel } from "@/lib/wiki-page-types"
import { cn } from "@/lib/utils"

import { isHostedDirectory, type FileNode } from "./types"

type SidebarMode = "knowledge" | "files"

interface HostedWorkspaceSidebarProps {
  projectName?: string | null
  files: FileNode[]
  selectedFilePath: string | null
  filterQuery: string
  newFilePath: string
  uploading: boolean
  preferredMode: SidebarMode
  onFilterQueryChange: (value: string) => void
  onNewFilePathChange: (value: string) => void
  onPrepareNewFile: () => void
  onSelectFile: (path: string) => void
  onUploadFiles: (files: FileList | null) => void
}

interface KnowledgeItem {
  path: string
  title: string
  type: string
  origin?: "raw-source"
}

const TYPE_CONFIG: Record<string, { icon: LucideIcon; color: string; order: number }> = {
  overview: { icon: Layout, color: "text-yellow-500", order: 0 },
  entity: { icon: Users, color: "text-blue-500", order: 1 },
  concept: { icon: Lightbulb, color: "text-purple-500", order: 2 },
  source: { icon: BookOpen, color: "text-orange-500", order: 3 },
  synthesis: { icon: GitMerge, color: "text-red-500", order: 4 },
  finding: { icon: TrendingUp, color: "text-violet-500", order: 5 },
  thesis: { icon: Target, color: "text-rose-500", order: 6 },
  methodology: { icon: BookOpen, color: "text-teal-500", order: 7 },
  comparison: { icon: BarChart3, color: "text-emerald-500", order: 8 },
  query: { icon: HelpCircle, color: "text-green-500", order: 9 },
}

export function HostedWorkspaceSidebar({
  projectName,
  files,
  selectedFilePath,
  filterQuery,
  newFilePath,
  uploading,
  preferredMode,
  onFilterQueryChange,
  onNewFilePathChange,
  onPrepareNewFile,
  onSelectFile,
  onUploadFiles,
}: HostedWorkspaceSidebarProps) {
  const [mode, setMode] = useState<SidebarMode>(preferredMode)
  const [expandedTypes, setExpandedTypes] = useState<Set<string>>(
    () => new Set(["overview", "entity", "concept", "source"]),
  )
  const [rawSourcesExpanded, setRawSourcesExpanded] = useState(false)

  useEffect(() => {
    setMode(preferredMode)
  }, [preferredMode])

  const filterValue = filterQuery.trim().toLowerCase()
  const fileTreeNodes = useMemo(() => files.map(mapFileTreeNode), [files])
  const knowledgeItems = useMemo(() => buildKnowledgeItems(files), [files])
  const rawSources = useMemo(
    () => knowledgeItems.filter((item) => item.origin === "raw-source"),
    [knowledgeItems],
  )
  const groupedKnowledgeItems = useMemo(() => {
    const grouped = new Map<string, KnowledgeItem[]>()

    knowledgeItems
      .filter((item) => item.origin !== "raw-source")
      .filter((item) => {
        if (!filterValue) {
          return true
        }
        const haystack = `${item.title} ${item.path}`.toLowerCase()
        return haystack.includes(filterValue)
      })
      .forEach((item) => {
        const items = grouped.get(item.type) ?? []
        items.push(item)
        grouped.set(item.type, items)
      })

    return [...grouped.entries()].sort((left, right) => {
      const leftConfig = typeConfig(left[0])
      const rightConfig = typeConfig(right[0])
      if (leftConfig.order === rightConfig.order) {
        return wikiTypeLabel(left[0]).localeCompare(wikiTypeLabel(right[0]))
      }
      return leftConfig.order - rightConfig.order
    })
  }, [filterValue, knowledgeItems])

  const filteredRawSources = useMemo(
    () =>
      rawSources.filter((item) => {
        if (!filterValue) {
          return true
        }
        const haystack = `${item.title} ${item.path}`.toLowerCase()
        return haystack.includes(filterValue)
      }),
    [filterValue, rawSources],
  )

  const wikiPageCount = knowledgeItems.filter((item) => item.origin !== "raw-source").length

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-background">
      <div className="border-b px-3 py-3">
        <div className="mb-3">
          <div className="truncate text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {projectName ?? "Hosted workspace"}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {wikiPageCount} wiki pages
          </div>
        </div>

        <SidebarTabs
          items={[
            { id: "knowledge", label: "Knowledge", count: wikiPageCount },
            { id: "files", label: "Files" },
          ]}
          value={mode}
          onValueChange={(value) => setMode(value as SidebarMode)}
        />

        <div className="mt-3 space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={filterQuery}
              onChange={(event) => onFilterQueryChange(event.target.value)}
              placeholder={mode === "knowledge" ? "Filter wiki pages" : "Filter files"}
              className="pl-8"
            />
          </div>

          {mode === "files" ? (
            <div className="space-y-2">
              <Input
                value={newFilePath}
                onChange={(event) => onNewFilePathChange(event.target.value)}
                placeholder="wiki/notes/new-page.md"
              />
              <div className="grid grid-cols-2 gap-2">
                <Button type="button" variant="outline" onClick={onPrepareNewFile}>
                  <Plus className="size-3.5" />
                  New page
                </Button>
                <label className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-md border border-input bg-background px-3 py-2 text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-accent hover:text-accent-foreground">
                  {uploading ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Upload className="size-3.5" />
                  )}
                  Upload
                  <input
                    type="file"
                    className="hidden"
                    multiple
                    disabled={uploading}
                    onChange={(event) => {
                      onUploadFiles(event.target.files)
                      event.currentTarget.value = ""
                    }}
                  />
                </label>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {mode === "files" ? (
          <FileTreeView
            nodes={fileTreeNodes}
            selectedPath={selectedFilePath}
            onSelect={onSelectFile}
            filterQuery={filterQuery}
            emptyState="Create a wiki page or upload source files to populate the workspace."
          />
        ) : (
          <ScrollArea className="h-full">
            <div className="p-2">
              {groupedKnowledgeItems.length === 0 && filteredRawSources.length === 0 ? (
                <div className="px-2 py-4 text-xs text-muted-foreground">
                  No wiki pages found.
                </div>
              ) : null}

              {groupedKnowledgeItems.map(([type, items]) => {
                const config = typeConfig(type)
                const Icon = config.icon
                const expanded = expandedTypes.has(type)

                return (
                  <div key={type} className="mb-1">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedTypes((current) => {
                          const next = new Set(current)
                          if (next.has(type)) {
                            next.delete(type)
                          } else {
                            next.add(type)
                          }
                          return next
                        })
                      }
                      className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50"
                    >
                      {expanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <Icon className={cn("h-3.5 w-3.5 shrink-0", config.color)} />
                      <span className="flex-1 text-left font-medium">{wikiTypeLabel(type)}</span>
                      <span className="text-xs text-muted-foreground">{items.length}</span>
                    </button>

                    {expanded ? (
                      <div className="ml-3">
                        {items.map((item) => {
                          const selected = selectedFilePath === item.path
                          return (
                            <button
                              key={item.path}
                              type="button"
                              onClick={() => onSelectFile(item.path)}
                              className={cn(
                                "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm",
                                selected
                                  ? "bg-accent text-accent-foreground"
                                  : "text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground",
                              )}
                              title={item.path}
                            >
                              <span className="truncate">{item.title}</span>
                            </button>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                )
              })}

              {filteredRawSources.length > 0 ? (
                <div className="mt-2 border-t pt-2">
                  <button
                    type="button"
                    onClick={() => setRawSourcesExpanded((current) => !current)}
                    className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent/50"
                  >
                    {rawSourcesExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <Globe className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                    <span className="flex-1 text-left font-medium text-muted-foreground">
                      Raw sources
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {filteredRawSources.length}
                    </span>
                  </button>

                  {rawSourcesExpanded ? (
                    <div className="ml-3">
                      {filteredRawSources.map((item) => {
                        const selected = selectedFilePath === item.path
                        return (
                          <button
                            key={item.path}
                            type="button"
                            onClick={() => onSelectFile(item.path)}
                            className={cn(
                              "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm",
                              selected
                                ? "bg-accent text-accent-foreground"
                                : "text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground",
                            )}
                            title={item.path}
                          >
                            <span className="truncate">{item.title}</span>
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </ScrollArea>
        )}
      </div>
    </div>
  )
}

function typeConfig(type: string): { icon: LucideIcon; color: string; order: number } {
  return TYPE_CONFIG[type] ?? {
    icon: FileText,
    color: "text-muted-foreground",
    order: 99,
  }
}

function mapFileTreeNode(node: FileNode): FileTreeViewNode {
  return {
    name: node.name,
    path: node.path,
    isDirectory: isHostedDirectory(node),
    children: node.children?.map(mapFileTreeNode),
  }
}

function buildKnowledgeItems(nodes: FileNode[]): KnowledgeItem[] {
  const items: KnowledgeItem[] = []

  flattenFiles(nodes).forEach((node) => {
    if (isHostedDirectory(node)) {
      return
    }

    if (node.path.startsWith("raw/sources/")) {
      items.push({
        path: node.path,
        title: formatTitle(node.name),
        type: "raw-source",
        origin: "raw-source",
      })
      return
    }

    if (!isWikiDocument(node.path)) {
      return
    }

    const type =
      node.path === "purpose.md" || node.path === "schema.md"
        ? "overview"
        : inferWikiTypeFromPath(node.path, node.name) ?? "other"

    items.push({
      path: node.path,
      title: formatTitle(node.name),
      type,
    })
  })

  return items.sort((left, right) => left.title.localeCompare(right.title))
}

function flattenFiles(nodes: FileNode[]): FileNode[] {
  const flattened: FileNode[] = []

  for (const node of nodes) {
    flattened.push(node)
    if (node.children?.length) {
      flattened.push(...flattenFiles(node.children))
    }
  }

  return flattened
}

function formatTitle(name: string): string {
  const normalized = name
    .replace(/\.[^.]+$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return normalized.replace(/\b\w/g, (character) => character.toUpperCase())
}

function isWikiDocument(path: string): boolean {
  const normalized = path.toLowerCase()
  if (normalized === "purpose.md" || normalized === "schema.md") {
    return true
  }
  return normalized.startsWith("wiki/") && normalized.endsWith(".md")
}
