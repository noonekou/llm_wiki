import { useCallback, useEffect } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { IconSidebar } from "./icon-sidebar"
import { UpdateBanner } from "./update-banner"
import { SidebarPanel } from "./sidebar-panel"
import { ContentArea } from "./content-area"
import { ResearchPanel } from "./research-panel"
import { ActivityPanel } from "./activity-panel"
import { useResearchStore } from "@/stores/research-store"
import { ErrorBoundary } from "@/components/error-boundary"
import { getAppLayoutVisibility } from "./app-layout-visibility"
import { WorkspaceShell } from "./workspace-shell"
import { FloatingChat } from "@/components/chat/floating-chat"

interface AppLayoutProps {
  onSwitchProject: () => void
}

export function AppLayout({ onSwitchProject }: AppLayoutProps) {
  const project = useWikiStore((s) => s.project)
  const activeView = useWikiStore((s) => s.activeView)
  const researchPanelOpen = useResearchStore((s) => s.panelOpen)
  const setFileTree = useWikiStore((s) => s.setFileTree)

  const loadFileTree = useCallback(async () => {
    if (!project) return
    try {
      const tree = await listDirectory(normalizePath(project.path))
      setFileTree(tree)
    } catch (err) {
      console.error("Failed to load file tree:", err)
    }
  }, [project, setFileTree])

  useEffect(() => {
    loadFileTree()
  }, [loadFileTree])

  // Settings and Chat are standalone views. Hide the project file tree,
  // activity strip, and optional right research panel there so those
  // screens use the whole work area.
  const { showLeftPanel, hasRightPanel } = getAppLayoutVisibility(activeView, researchPanelOpen)

  return (
    <>
      <WorkspaceShell
        topBanner={<UpdateBanner />}
        navigation={<IconSidebar onSwitchProject={onSwitchProject} />}
        showLeftPanel={showLeftPanel}
        showRightPanel={hasRightPanel}
        leftPanel={
          <div className="flex h-full flex-col overflow-hidden">
            <div className="flex-1 overflow-hidden">
              <SidebarPanel />
            </div>
            <ActivityPanel />
          </div>
        }
        centerPanel={
          <ErrorBoundary>
            <ContentArea />
          </ErrorBoundary>
        }
        rightPanel={
          <ErrorBoundary>
            <ResearchPanel />
          </ErrorBoundary>
        }
      />
      {activeView !== "chat" && <FloatingChat />}
    </>
  )
}
