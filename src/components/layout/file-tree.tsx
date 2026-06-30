import { FolderOpen } from "lucide-react"
import { message } from "@tauri-apps/plugin-dialog"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { useTranslation } from "react-i18next"
import { openProjectFolder } from "@/commands/fs"
import { FileTreeView, type FileTreeViewNode } from "./file-tree-view"

function mapTreeNode(node: FileNode): FileTreeViewNode {
  return {
    name: node.name,
    path: node.path,
    isDirectory: node.is_dir,
    children: node.children?.map(mapTreeNode),
  }
}

export function FileTree() {
  const { t } = useTranslation()
  const fileTree = useWikiStore((s) => s.fileTree)
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const openPathInPreview = useWikiStore((s) => s.openPathInPreview)

  const handleOpenProjectFolder = async () => {
    if (!project) return

    try {
      await openProjectFolder(project.path)
    } catch (err) {
      console.error("[FileTree] open project folder failed:", err)
      await message(
        t("fileTree.openProjectFolderFailed", {
          defaultValue: "Failed to open the project folder.",
        }),
        {
          title: t("fileTree.openProjectFolder", {
            defaultValue: "Open project folder",
          }),
          kind: "error",
        },
      )
    }
  }

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
        {t("fileTree.noProject")}
      </div>
    )
  }

  return (
    <FileTreeView
      title={project.name}
      nodes={fileTree.map(mapTreeNode)}
      selectedPath={selectedFile}
      onSelect={openPathInPreview}
      emptyState={t("fileTree.noFiles", { defaultValue: "No files found." })}
      footer={
        <div className="p-2">
          <button
            type="button"
            onClick={() => void handleOpenProjectFolder()}
            className="flex w-full items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-accent-foreground"
            title={project.path}
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("fileTree.openProjectFolder", { defaultValue: "Open project folder" })}
            </span>
          </button>
        </div>
      }
    />
  )
}
