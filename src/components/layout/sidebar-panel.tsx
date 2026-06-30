import { useState } from "react"
import { useTranslation } from "react-i18next"
import { KnowledgeTree } from "./knowledge-tree"
import { FileTree } from "./file-tree"
import { SidebarTabs } from "./sidebar-tabs"

export function SidebarPanel() {
  const { t } = useTranslation()
  const [mode, setMode] = useState<"knowledge" | "files">("knowledge")

  return (
    <div className="flex h-full flex-col">
      <SidebarTabs
        items={[
          { id: "knowledge", label: t("sidebar.knowledge") },
          { id: "files", label: t("sidebar.files") },
        ]}
        value={mode}
        onValueChange={(value) => setMode(value as "knowledge" | "files")}
      />
      <div className="flex-1 overflow-hidden">
        {mode === "knowledge" ? <KnowledgeTree /> : <FileTree />}
      </div>
    </div>
  )
}
