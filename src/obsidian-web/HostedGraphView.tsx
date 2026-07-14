import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Graph from "graphology"
import louvain from "graphology-communities-louvain"
import { SigmaContainer, useLoadGraph, useRegisterEvents, useSetSettings, useSigma } from "@react-sigma/core"
import "@react-sigma/core/lib/style.css"
import type { SigmaNodeEventPayload } from "sigma/types"
import forceAtlas2 from "graphology-layout-forceatlas2"
import {
  Filter,
  Layers,
  Loader2,
  Maximize,
  Network,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ErrorBoundary } from "@/components/error-boundary"
import { hostedApi } from "../hosted/api"
import type { GraphNode as ApiGraphNode, GraphEdge as ApiGraphEdge } from "../hosted/types"

// ---------- Types ----------

interface DisplayNode {
  id: string
  label: string
  type: string
  path: string
  linkCount: number
  community: number
}

interface DisplayEdge {
  source: string
  target: string
  weight: number
}

type ColorMode = "type" | "community"
type HoverState = { node: string; neighbors: Set<string> } | null

interface HiddenTypes {
  types: Set<string>
}

// ---------- Constants ----------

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

const COMMUNITY_COLORS = [
  "#60a5fa", "#4ade80", "#fbbf24", "#fb7185", "#a78bfa",
  "#22d3ee", "#f97316", "#84cc16",
]

const CUSTOM_NODE_COLORS = [
  "#38bdf8", "#34d399", "#fbbf24", "#fb7185", "#a78bfa",
  "#22d3ee", "#f97316", "#84cc16",
]

const BASE_NODE_SIZE = 8
const MAX_NODE_SIZE = 28
const DEFAULT_GRAPH_SPACING = 1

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

// ---------- Helpers ----------

function nodeColor(type: string): string {
  if (NODE_TYPE_COLORS[type]) return NODE_TYPE_COLORS[type]
  let hash = 0
  for (const char of type) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return CUSTOM_NODE_COLORS[hash % CUSTOM_NODE_COLORS.length] ?? NODE_TYPE_COLORS.other
}

function graphDensityScale(nodeCount: number): number {
  if (nodeCount <= 150) return 1
  return Math.max(0.35, Math.sqrt(150 / nodeCount))
}

function nodeSize(linkCount: number, maxLinks: number, nodeCount: number): number {
  if (maxLinks === 0) return BASE_NODE_SIZE
  const ratio = linkCount / maxLinks
  const size = BASE_NODE_SIZE + Math.sqrt(ratio) * (MAX_NODE_SIZE - BASE_NODE_SIZE)
  return size * graphDensityScale(nodeCount)
}

function layoutIterations(nodeCount: number): number {
  if (nodeCount > 2500) return 28
  if (nodeCount > 1200) return 40
  if (nodeCount > 600) return 65
  if (nodeCount > 250) return 90
  return 140
}

function edgeVisibilityThreshold(nodeCount: number): number {
  if (nodeCount > 2500) return 0.16
  if (nodeCount > 1200) return 0.1
  if (nodeCount > 700) return 0.05
  return 0
}

function labelSizeThreshold(nodeCount: number): number {
  if (nodeCount > 2500) return 18
  if (nodeCount > 1200) return 14
  if (nodeCount > 600) return 10
  return 6
}

function labelDensity(nodeCount: number): number {
  if (nodeCount > 2500) return 0.08
  if (nodeCount > 1200) return 0.14
  if (nodeCount > 600) return 0.24
  return 0.4
}

function mixColor(color1: string, color2: string, ratio: number): string {
  const hex = (c: string) => parseInt(c, 16)
  const r1 = hex(color1.slice(1, 3)), g1 = hex(color1.slice(3, 5)), b1 = hex(color1.slice(5, 7))
  const r2 = hex(color2.slice(1, 3)), g2 = hex(color2.slice(3, 5)), b2 = hex(color2.slice(5, 7))
  const r = Math.round(r1 + (r2 - r1) * ratio)
  const g = Math.round(g1 + (g2 - g1) * ratio)
  const b = Math.round(b1 + (b2 - b1) * ratio)
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`
}

function graphDataKey(nodes: readonly DisplayNode[], edges: readonly DisplayEdge[], spacing: number): string {
  let h = 2166136261
  for (const n of nodes) {
    for (let i = 0; i < n.id.length; i++) { h ^= n.id.charCodeAt(i); h = Math.imul(h, 16777619) }
  }
  return `${h >>> 0}:${nodes.length}:${edges.length}:${spacing.toFixed(2)}`
}

function useResolvedDarkMode(): boolean {
  const [isDark, setIsDark] = useState(() => document.documentElement.classList.contains("dark"))
  useEffect(() => {
    const root = document.documentElement
    const sync = () => setIsDark(root.classList.contains("dark"))
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
  }, [])
  return isDark
}

function buildCommunities(apiNodes: ApiGraphNode[], apiEdges: ApiGraphEdge[]): Map<string, number> {
  if (apiNodes.length === 0) return new Map()
  const g = new Graph({ type: "undirected", multi: false })
  for (const n of apiNodes) {
    if (!g.hasNode(n.id)) g.addNode(n.id)
  }
  for (const e of apiEdges) {
    if (g.hasNode(e.source) && g.hasNode(e.target) && e.source !== e.target && !g.hasEdge(e.source, e.target)) {
      g.addEdge(e.source, e.target)
    }
  }
  try {
    const assignments = louvain(g)
    return new Map(Object.entries(assignments))
  } catch {
    return new Map()
  }
}

// ---------- Position cache ----------

const positionCache = new Map<string, { x: number; y: number }>()
let lastLayoutKey = ""

// ---------- Inner components ----------

function GraphLoader({
  nodes,
  edges,
  colorMode,
  graphSpacing,
}: {
  nodes: DisplayNode[]
  edges: DisplayEdge[]
  colorMode: ColorMode
  graphSpacing: number
}) {
  const loadGraph = useLoadGraph()
  const sigma = useSigma()

  useEffect(() => {
    const dataKey = graphDataKey(nodes, edges, graphSpacing)
    const needsLayout = dataKey !== lastLayoutKey

    const graph = new Graph()
    const maxLinks = Math.max(...nodes.map((n) => n.linkCount), 1)
    const weakEdgeThreshold = edgeVisibilityThreshold(nodes.length)

    for (const node of nodes) {
      const cached = positionCache.get(node.id)
      const color = colorMode === "community"
        ? COMMUNITY_COLORS[node.community % COMMUNITY_COLORS.length]
        : nodeColor(node.type)
      graph.addNode(node.id, {
        type: "circle",
        x: cached?.x ?? Math.random() * 100,
        y: cached?.y ?? Math.random() * 100,
        size: nodeSize(node.linkCount, maxLinks, nodes.length),
        color,
        label: node.label,
        nodeType: node.type,
        nodePath: node.path,
        community: node.community,
      })
    }

    const maxWeight = Math.max(...edges.map((e) => e.weight), 1)
    for (const edge of edges) {
      if (graph.hasNode(edge.source) && graph.hasNode(edge.target)) {
        const key = `${edge.source}->${edge.target}`
        if (!graph.hasEdge(key) && !graph.hasEdge(`${edge.target}->${edge.source}`)) {
          const nw = edge.weight / maxWeight
          const size = 0.5 + nw * 3.5
          const alpha = Math.round(40 + nw * 180)
          graph.addEdgeWithKey(key, edge.source, edge.target, {
            color: `rgba(100,116,139,${alpha / 255})`,
            size,
            weight: edge.weight,
            normalizedWeight: nw,
            sourceNode: edge.source,
            targetNode: edge.target,
            lowPriority: weakEdgeThreshold > 0 && nw < weakEdgeThreshold,
          })
        }
      }
    }

    if (needsLayout) {
      lastLayoutKey = dataKey
      const settings = forceAtlas2.inferSettings(graph)
      forceAtlas2.assign(graph, {
        iterations: layoutIterations(nodes.length),
        settings: {
          ...settings,
          gravity: 1,
          scalingRatio: graphSpacing * (nodes.length > 400 ? 3 : 2),
          strongGravityMode: true,
          barnesHutOptimize: nodes.length > 50,
        },
      })
      graph.forEachNode((id, attrs) => {
        positionCache.set(id, { x: attrs.x as number, y: attrs.y as number })
      })
    }

    loadGraph(graph)
    sigma.refresh()
  }, [loadGraph, sigma, nodes, edges, colorMode, graphSpacing])

  return null
}

function GraphRenderSettings({
  hoverState,
  highlightedNodes,
  nodeCount,
  isDark,
}: {
  hoverState: HoverState
  highlightedNodes: Set<string>
  nodeCount: number
  isDark: boolean
}) {
  const sigma = useSigma()
  const setSettings = useSetSettings()
  const mutedTarget = isDark ? "#334155" : "#e2e8f0"
  const dimmedEdge = isDark ? "rgba(71,85,105,0.12)" : "rgba(148,163,184,0.22)"
  const activeEdge = isDark ? "#38bdf8" : "#1e293b"

  useEffect(() => {
    setSettings({
      hideEdgesOnMove: true,
      hideLabelsOnMove: true,
      labelDensity: labelDensity(nodeCount),
      labelRenderedSizeThreshold: labelSizeThreshold(nodeCount),
      renderEdgeLabels: false,
      nodeReducer: (node, attrs) => {
        const result = { ...attrs }
        const hasHover = !!hoverState
        const hasHighlight = highlightedNodes.size > 0
        const isHoverNode = hoverState?.node === node
        const isHoverNeighbor = hoverState?.neighbors.has(node) ?? false
        const isHighlighted = highlightedNodes.has(node)
        if (isHighlighted) { result.size = (attrs.size ?? BASE_NODE_SIZE) * 1.5; result.zIndex = 10; result.forceLabel = true }
        if (isHoverNode) { result.size = (attrs.size ?? BASE_NODE_SIZE) * 1.4; result.zIndex = 10; result.forceLabel = true }
        if ((hasHover && !isHoverNode && !isHoverNeighbor) || (hasHighlight && !isHighlighted)) {
          result.color = mixColor(attrs.color ?? "#94a3b8", mutedTarget, 0.75)
          result.label = ""
          result.size = (attrs.size ?? BASE_NODE_SIZE) * 0.6
        }
        return result
      },
      edgeReducer: (_edge, attrs) => {
        const result = { ...attrs }
        const source = String(attrs.sourceNode ?? "")
        const target = String(attrs.targetNode ?? "")
        const hasHover = !!hoverState
        const hasHighlight = highlightedNodes.size > 0
        const hoverEdge = hasHover && (source === hoverState?.node || target === hoverState?.node)
        const highlightedEdge = hasHighlight && highlightedNodes.has(source) && highlightedNodes.has(target)
        if (attrs.lowPriority && !hoverEdge && !highlightedEdge) { result.hidden = true; return result }
        if ((hasHover && !hoverEdge) || (hasHighlight && !highlightedEdge)) { result.color = dimmedEdge; result.size = 0.3 }
        if (hoverEdge || highlightedEdge) { result.color = activeEdge; result.size = Math.max(2, (attrs.size ?? 1) * 1.5) }
        return result
      },
    })
    sigma.refresh()
  }, [setSettings, sigma, hoverState, highlightedNodes, nodeCount, mutedTarget, dimmedEdge, activeEdge])

  return null
}

function EventHandler({
  onNodeClick,
  onHoverChange,
}: {
  onNodeClick: (nodeId: string) => void
  onHoverChange: (state: HoverState) => void
}) {
  const registerEvents = useRegisterEvents()
  const sigma = useSigma()

  useEffect(() => {
    registerEvents({
      clickNode: ({ node }) => onNodeClick(node),
      enterNode: ({ node }) => {
        sigma.getContainer().style.cursor = "pointer"
        onHoverChange({ node, neighbors: new Set(sigma.getGraph().neighbors(node)) })
      },
      leaveNode: () => {
        sigma.getContainer().style.cursor = "default"
        onHoverChange(null)
      },
    })
  }, [registerEvents, sigma, onNodeClick, onHoverChange])

  return null
}

function ZoomControls() {
  const sigma = useSigma()
  return (
    <div className="absolute top-3 right-3 flex flex-col gap-1">
      <Button variant="outline" size="icon" className="h-7 w-7 bg-background/80 backdrop-blur-sm"
        onClick={() => sigma.getCamera().animatedZoom({ duration: 200 })}>
        <ZoomIn className="h-3.5 w-3.5" />
      </Button>
      <Button variant="outline" size="icon" className="h-7 w-7 bg-background/80 backdrop-blur-sm"
        onClick={() => sigma.getCamera().animatedUnzoom({ duration: 200 })}>
        <ZoomOut className="h-3.5 w-3.5" />
      </Button>
      <Button variant="outline" size="icon" className="h-7 w-7 bg-background/80 backdrop-blur-sm"
        onClick={() => sigma.getCamera().animatedReset({ duration: 300 })}>
        <Maximize className="h-3.5 w-3.5" />
      </Button>
    </div>
  )
}

// ---------- Main component ----------

export function HostedGraphView({
  projectId,
  onSelectFile,
}: {
  projectId: string
  onSelectFile: (path: string) => void
}) {
  const isDark = useResolvedDarkMode()
  const labelColor = isDark ? "#e2e8f0" : "#1e293b"
  const defaultEdge = isDark ? "rgba(100,116,139,0.18)" : "#cbd5e1"

  const [nodes, setNodes] = useState<DisplayNode[]>([])
  const [edges, setEdges] = useState<DisplayEdge[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [colorMode, setColorMode] = useState<ColorMode>("type")
  const [hoverState, setHoverState] = useState<HoverState>(null)
  const [highlightedNodes, setHighlightedNodes] = useState<Set<string>>(new Set())
  const [graphSpacing, setGraphSpacing] = useState(DEFAULT_GRAPH_SPACING)
  const [graphSearch, setGraphSearch] = useState("")
  const [graphSearchOpen, setGraphSearchOpen] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(new Set())
  const [sigmaKey, setSigmaKey] = useState(0)
  const graphSearchInputRef = useRef<HTMLInputElement>(null)

  const loadGraph = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await hostedApi.graphProject(projectId, { limit: 500 })
      const communityMap = buildCommunities(response.nodes, response.edges)

      const displayNodes: DisplayNode[] = response.nodes.map((n) => ({
        id: n.id,
        label: n.label,
        type: n.nodeType,
        path: n.path,
        linkCount: n.linkCount,
        community: communityMap.get(n.id) ?? 0,
      }))

      const displayEdges: DisplayEdge[] = response.edges.map((e) => ({
        source: e.source,
        target: e.target,
        weight: e.weight,
      }))

      positionCache.clear()
      lastLayoutKey = ""
      setNodes(displayNodes)
      setEdges(displayEdges)
      setSigmaKey((k) => k + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load graph")
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void loadGraph()
  }, [loadGraph])

  useEffect(() => {
    if (!graphSearchOpen) return
    const id = window.requestAnimationFrame(() => graphSearchInputRef.current?.focus())
    return () => window.cancelAnimationFrame(id)
  }, [graphSearchOpen])

  const handleNodeClick = useCallback((nodeId: string) => {
    const node = nodes.find((n) => n.id === nodeId)
    if (node) onSelectFile(node.path)
  }, [nodes, onSelectFile])

  const filteredNodes = useMemo(() => {
    return nodes.filter((n) => !hiddenTypes.has(n.type))
  }, [nodes, hiddenTypes])

  const filteredEdges = useMemo(() => {
    const ids = new Set(filteredNodes.map((n) => n.id))
    return edges.filter((e) => ids.has(e.source) && ids.has(e.target))
  }, [filteredNodes, edges])

  const searchActive = graphSearch.trim().length > 0
  const searchedNodes = useMemo(() => {
    if (!searchActive) return filteredNodes
    const q = graphSearch.toLowerCase()
    return filteredNodes.filter((n) =>
      n.label.toLowerCase().includes(q) || n.type.toLowerCase().includes(q)
    )
  }, [filteredNodes, graphSearch, searchActive])

  const searchedEdges = useMemo(() => {
    const ids = new Set(searchedNodes.map((n) => n.id))
    return filteredEdges.filter((e) => ids.has(e.source) && ids.has(e.target))
  }, [filteredNodes, filteredEdges, searchedNodes])

  const matchedNodeIds = useMemo(() => {
    if (!searchActive) return new Set<string>()
    return new Set(searchedNodes.map((n) => n.id))
  }, [searchedNodes, searchActive])

  const typeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const n of nodes) counts.set(n.type, (counts.get(n.type) ?? 0) + 1)
    return counts
  }, [nodes])

  const toggleType = (type: string) => {
    setHiddenTypes((prev) => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  const hiddenCount = nodes.length - filteredNodes.length

  if (loading) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <Loader2 className="h-8 w-8 animate-spin opacity-50" />
        <p className="text-sm">正在构建知识图谱…</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <Network className="h-10 w-10 opacity-30" />
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void loadGraph()}>重试</Button>
      </div>
    )
  }

  if (!loading && nodes.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <Network className="h-10 w-10 opacity-30" />
        <p className="text-sm">暂无知识图谱数据</p>
        <p className="text-xs">请先导入并索引文件</p>
      </div>
    )
  }

  return (
    <div className="relative flex h-full flex-col">
      {/* Header */}
      <div className="flex items-center justify-between border-b px-4 py-2 shrink-0">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-medium">知识图谱</span>
          </div>
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className="rounded bg-muted px-1.5 py-0.5">{searchedNodes.length}/{nodes.length} 页</span>
            <span className="rounded bg-muted px-1.5 py-0.5">{searchedEdges.length}/{edges.length} 链接</span>
            {hiddenCount > 0 && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                {hiddenCount} 隐藏
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          {graphSearchOpen || searchActive ? (
            <div className="relative mr-1 w-48">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={graphSearchInputRef}
                value={graphSearch}
                onChange={(e) => setGraphSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { setGraphSearch(""); setGraphSearchOpen(false) }
                }}
                className="h-7 w-full rounded-md border bg-background pl-7 pr-7 text-xs outline-none placeholder:text-muted-foreground focus:border-ring"
                placeholder="搜索节点…"
              />
              <button type="button"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => { setGraphSearch(""); setGraphSearchOpen(false) }}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => setGraphSearchOpen(true)} title="搜索节点">
              <Search className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button variant={showFilters ? "secondary" : "ghost"} size="sm" className="h-7 gap-1 text-xs"
            onClick={() => setShowFilters((v) => !v)}>
            <Filter className="h-3 w-3" />
            筛选
          </Button>
          {hiddenTypes.size > 0 && (
            <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs"
              onClick={() => setHiddenTypes(new Set())}>
              <RotateCcw className="h-3 w-3" />
              重置
            </Button>
          )}
          <Button variant={colorMode === "type" ? "secondary" : "ghost"} size="sm" className="h-7 gap-1 text-xs"
            onClick={() => setColorMode("type")}>
            <Tag className="h-3 w-3" />
            类型
          </Button>
          <Button variant={colorMode === "community" ? "secondary" : "ghost"} size="sm" className="h-7 gap-1 text-xs"
            onClick={() => setColorMode("community")}>
            <Layers className="h-3 w-3" />
            社区
          </Button>
          <Button variant="ghost" size="sm" className="h-7 w-7 p-0" onClick={() => void loadGraph()} title="刷新">
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Filter panel */}
      {showFilters && (
        <div className="border-b px-4 py-3 shrink-0">
          <div className="flex flex-wrap gap-2">
            {[...typeCounts.entries()].map(([type, count]) => (
              <button
                key={type}
                type="button"
                onClick={() => toggleType(type)}
                className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-opacity ${
                  hiddenTypes.has(type) ? "opacity-40" : "opacity-100"
                }`}
                style={{ borderColor: nodeColor(type), color: nodeColor(type) }}
              >
                <span
                  className="inline-block h-2 w-2 rounded-full"
                  style={{ background: nodeColor(type) }}
                />
                {NODE_TYPE_LABELS[type] ?? type}
                <span className="text-muted-foreground">{count}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Canvas */}
      <div className="relative flex-1 min-h-0 overflow-hidden bg-background" onContextMenu={(e) => e.preventDefault()}>
        {searchedNodes.length === 0 && nodes.length > 0 ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background/85 text-muted-foreground">
            <Search className="h-8 w-8 opacity-40" />
            <p className="text-sm">{searchActive ? "无搜索结果" : "无可见节点"}</p>
            {searchActive && (
              <Button variant="outline" size="sm" className="pointer-events-auto"
                onClick={() => setGraphSearch("")}>清除搜索</Button>
            )}
          </div>
        ) : null}

        <ErrorBoundary>
          <SigmaContainer
            key={sigmaKey}
            style={{ width: "100%", height: "100%", background: "transparent" }}
            settings={{
              defaultNodeType: "circle",
              renderEdgeLabels: false,
              hideEdgesOnMove: true,
              hideLabelsOnMove: true,
              defaultEdgeColor: defaultEdge,
              defaultNodeColor: "#94a3b8",
              labelSize: 13,
              labelWeight: "bold",
              labelColor: { color: labelColor },
              stagePadding: 30,
            }}
          >
            <GraphLoader
              nodes={searchedNodes}
              edges={searchedEdges}
              colorMode={colorMode}
              graphSpacing={graphSpacing}
            />
            <EventHandler
              onNodeClick={handleNodeClick}
              onHoverChange={setHoverState}
            />
            <GraphRenderSettings
              hoverState={hoverState}
              highlightedNodes={searchActive ? matchedNodeIds : highlightedNodes}
              nodeCount={searchedNodes.length}
              isDark={isDark}
            />
            <ZoomControls />
          </SigmaContainer>
        </ErrorBoundary>
      </div>

      {/* Legend */}
      <div className="absolute bottom-4 left-4 rounded-xl border border-border bg-background/90 px-3 py-2 text-xs backdrop-blur-sm shadow">
        <div className="mb-1.5 flex items-center justify-between gap-4">
          <span className="font-semibold text-muted-foreground">节点类型</span>
          {colorMode === "community" && (
            <span className="text-muted-foreground">社区模式</span>
          )}
        </div>
        <div className="space-y-1">
          {[...typeCounts.entries()].map(([type, count]) => (
            <div key={type} className={`flex items-center gap-2 ${hiddenTypes.has(type) ? "opacity-40" : ""}`}>
              <span className="inline-block h-2.5 w-2.5 rounded-full shrink-0" style={{ background: nodeColor(type) }} />
              <span className="text-muted-foreground capitalize">{NODE_TYPE_LABELS[type] ?? type}</span>
              <span className="ml-auto pl-3 font-medium">{count}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
