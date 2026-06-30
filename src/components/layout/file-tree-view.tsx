import { useEffect, useMemo, useState } from "react"
import type { ReactNode } from "react"
import { ChevronDown, ChevronRight, File, Folder } from "lucide-react"

import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"

export interface FileTreeViewNode {
  name: string
  path: string
  isDirectory: boolean
  children?: FileTreeViewNode[]
}

interface FileTreeViewProps {
  title?: string
  nodes: FileTreeViewNode[]
  selectedPath?: string | null
  onSelect: (path: string) => void
  emptyState?: ReactNode
  footer?: ReactNode
  filterQuery?: string
  initialExpandedDepth?: number
  className?: string
}

export function FileTreeView({
  title,
  nodes,
  selectedPath,
  onSelect,
  emptyState,
  footer,
  filterQuery = "",
  initialExpandedDepth = 1,
  className,
}: FileTreeViewProps) {
  const normalizedQuery = filterQuery.trim().toLowerCase()
  const filteredNodes = useMemo(
    () => filterTreeNodes(nodes, normalizedQuery),
    [nodes, normalizedQuery],
  )
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => collectExpandedPaths(nodes, initialExpandedDepth),
  )

  useEffect(() => {
    setExpandedPaths((current) => {
      const availablePaths = collectDirectoryPaths(nodes)
      const next = new Set<string>()

      current.forEach((path) => {
        if (availablePaths.has(path)) {
          next.add(path)
        }
      })

      collectExpandedPaths(nodes, initialExpandedDepth).forEach((path) => next.add(path))

      if (normalizedQuery) {
        collectDirectoryPaths(filteredNodes).forEach((path) => next.add(path))
      }

      return next
    })
  }, [filteredNodes, initialExpandedDepth, normalizedQuery, nodes])

  return (
    <div className={cn("flex h-full min-w-0 flex-col overflow-hidden", className)}>
      <ScrollArea className="min-h-0 flex-1 overflow-hidden">
        <div className="p-2">
          {title ? (
            <div className="mb-2 px-2 text-xs font-semibold uppercase text-muted-foreground">
              {title}
            </div>
          ) : null}
          {filteredNodes.length === 0 ? (
            <div className="px-2 py-4 text-xs text-muted-foreground">
              {emptyState ?? "No files found."}
            </div>
          ) : (
            filteredNodes.map((node) => (
              <TreeNode
                key={node.path}
                node={node}
                depth={0}
                selectedPath={selectedPath}
                onSelect={onSelect}
                expandedPaths={expandedPaths}
                setExpandedPaths={setExpandedPaths}
                forceExpanded={Boolean(normalizedQuery)}
              />
            ))
          )}
        </div>
      </ScrollArea>
      {footer ? <div className="shrink-0 border-t">{footer}</div> : null}
    </div>
  )
}

function TreeNode({
  node,
  depth,
  selectedPath,
  onSelect,
  expandedPaths,
  setExpandedPaths,
  forceExpanded,
}: {
  node: FileTreeViewNode
  depth: number
  selectedPath?: string | null
  onSelect: (path: string) => void
  expandedPaths: Set<string>
  setExpandedPaths: React.Dispatch<React.SetStateAction<Set<string>>>
  forceExpanded: boolean
}) {
  const isSelected = selectedPath === node.path
  const paddingLeft = 12 + depth * 16

  if (node.isDirectory) {
    const expanded = forceExpanded || expandedPaths.has(node.path)

    return (
      <div>
        <button
          type="button"
          onClick={() =>
            setExpandedPaths((current) => {
              const next = new Set(current)
              if (next.has(node.path)) {
                next.delete(node.path)
              } else {
                next.add(node.path)
              }
              return next
            })
          }
          className="flex w-full items-center gap-1 py-1 text-sm text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground"
          style={{ paddingLeft }}
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <Folder className="h-3.5 w-3.5 shrink-0 text-blue-400" />
          <span className="truncate">{node.name}</span>
        </button>
        {expanded && node.children?.map((child) => (
          <TreeNode
            key={child.path}
            node={child}
            depth={depth + 1}
            selectedPath={selectedPath}
            onSelect={onSelect}
            expandedPaths={expandedPaths}
            setExpandedPaths={setExpandedPaths}
            forceExpanded={forceExpanded}
          />
        ))}
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={() => onSelect(node.path)}
      className={cn(
        "flex w-full items-center gap-1 py-1 text-sm",
        isSelected
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground",
      )}
      style={{ paddingLeft: paddingLeft + 14 }}
    >
      <File className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{node.name}</span>
    </button>
  )
}

function filterTreeNodes(nodes: FileTreeViewNode[], query: string): FileTreeViewNode[] {
  if (!query) {
    return nodes
  }

  const filtered: FileTreeViewNode[] = []

  for (const node of nodes) {
    const haystack = `${node.name} ${node.path}`.toLowerCase()

    if (node.isDirectory) {
      const children = filterTreeNodes(node.children ?? [], query)
      if (haystack.includes(query) || children.length > 0) {
        filtered.push({ ...node, children })
      }
      continue
    }

    if (haystack.includes(query)) {
      filtered.push(node)
    }
  }

  return filtered
}

function collectExpandedPaths(
  nodes: FileTreeViewNode[],
  maxDepth: number,
  depth = 0,
  result = new Set<string>(),
): Set<string> {
  for (const node of nodes) {
    if (!node.isDirectory) {
      continue
    }
    if (depth < maxDepth) {
      result.add(node.path)
    }
    collectExpandedPaths(node.children ?? [], maxDepth, depth + 1, result)
  }
  return result
}

function collectDirectoryPaths(
  nodes: FileTreeViewNode[],
  result = new Set<string>(),
): Set<string> {
  for (const node of nodes) {
    if (!node.isDirectory) {
      continue
    }
    result.add(node.path)
    collectDirectoryPaths(node.children ?? [], result)
  }
  return result
}
