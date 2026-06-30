#!/usr/bin/env node

import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const isWindows = process.platform === "win32"
const nodeCommand = isWindows ? "node.exe" : "node"

const child = spawn(nodeCommand, ["./scripts/dev-hosted.mjs", ...process.argv.slice(2)], {
  cwd: repoRoot,
  env: {
    ...process.env,
    LLM_WIKI_WEB_LABEL: "obsidian-web",
    LLM_WIKI_WEB_SCRIPT: "dev:obsidian-web",
    LLM_WIKI_HOSTED_WEB_PORT: process.env.LLM_WIKI_HOSTED_WEB_PORT || "1422",
    LLM_WIKI_IGNORE_PID: String(process.pid),
  },
  stdio: "inherit",
})

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
