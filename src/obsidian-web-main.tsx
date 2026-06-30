import React from "react"
import ReactDOM from "react-dom/client"

import ObsidianWebApp from "./obsidian-web/ObsidianWebApp"
import { initializeHostedTheme } from "./hosted/theme"
import "./index.css"
import "@/i18n"

async function initObsidianWebApp() {
  try {
    initializeHostedTheme()

    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <ObsidianWebApp />
      </React.StrictMode>,
    )
  } catch (err) {
    console.error("[startup] failed to initialize obsidian web app:", err)
    const root = document.getElementById("root")
    if (root) {
      const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
      root.innerHTML = `
        <div style="font-family: system-ui, sans-serif; padding: 24px; color: #111; color: light-dark(#111, #f5f5f5); background: #fff; background: light-dark(#fff, #111); min-height: 100vh; color-scheme: light dark;">
          <h1 style="font-size: 18px; margin: 0 0 12px;">Obsidian Web failed to start</h1>
          <p style="margin: 0 0 12px;">The obsidian web startup code threw an error before React could render.</p>
          <pre style="white-space: pre-wrap; border: 1px solid light-dark(#ddd, #333); border-radius: 8px; padding: 12px; background: light-dark(#f7f7f7, #1d1d1d);">${message.replace(/[&<>"']/g, (ch) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          }[ch] ?? ch))}</pre>
        </div>
      `
    }
  }
}

void initObsidianWebApp()
