#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const isWindows = process.platform === "win32"
const args = process.argv.slice(2)

const cargoCommand = isWindows ? "cargo.exe" : "cargo"
const npmCommand = isWindows ? "npm.cmd" : "npm"
const appLabel = process.env.LLM_WIKI_WEB_LABEL || "hosted"
const webScript = process.env.LLM_WIKI_WEB_SCRIPT || "dev:hosted"
const ignoredPid = Number(process.env.LLM_WIKI_IGNORE_PID || "0")

const exposeLan = args.includes("--lan")
const publicHost = resolvePublicHost()
const serverHost = process.env.LLM_WIKI_SERVER_HOST || (publicHost ? "0.0.0.0" : "127.0.0.1")
const serverPort = process.env.LLM_WIKI_SERVER_PORT || "8787"
const webHost = process.env.LLM_WIKI_HOSTED_WEB_HOST || (publicHost ? "0.0.0.0" : "127.0.0.1")
const webPort = process.env.LLM_WIKI_HOSTED_WEB_PORT || "1420"
const browserApiHost = process.env.LLM_WIKI_HOSTED_API_HOST || publicHost || serverHost
const browserWebHost = publicHost || webHost
const apiUrl =
  process.env.VITE_LLM_WIKI_SERVER_URL || `http://${browserApiHost}:${serverPort}`

const children = []
let shuttingDown = false
let forceKillTimer = null
let forceQuitTimer = null

function listProcesses() {
  try {
    return execFileSync("ps", ["-axo", "pid=,command="], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(\d+)\s+(.*)$/)
        return match ? { pid: Number(match[1]), command: match[2] } : null
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function isManagedHostedSession(command) {
  return (
    command.includes("node ./scripts/dev-hosted.mjs") ||
    command.includes("node scripts/dev-hosted.mjs") ||
    command.includes("node ./scripts/dev-obsidian-web.mjs") ||
    command.includes("node scripts/dev-obsidian-web.mjs")
  )
}

async function stopExistingHostedSessions() {
  if (isWindows) {
    return
  }

  const staleSessions = listProcesses().filter(
    (entry) =>
      entry.pid !== process.pid &&
      entry.pid !== ignoredPid &&
      isManagedHostedSession(entry.command),
  )

  if (staleSessions.length === 0) {
    return
  }

  console.log(
    `[${appLabel}] stopping ${staleSessions.length} existing session(s) before restart`,
  )

  for (const session of staleSessions) {
    try {
      process.kill(session.pid, "SIGINT")
    } catch {
      // ignore already-exited processes
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 1500))

  for (const session of staleSessions) {
    try {
      process.kill(session.pid, 0)
      process.kill(session.pid, "SIGTERM")
    } catch {
      // ignore already-exited processes
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 500))
}

function resolvePublicHost() {
  const explicit = process.env.LLM_WIKI_HOSTED_PUBLIC_HOST?.trim()
  if (explicit) {
    return explicit
  }
  if (!exposeLan) {
    return ""
  }
  const detected = detectLanIpv4()
  if (!detected) {
    console.error(`[${appLabel}] failed to detect a LAN IPv4 address for --lan`)
    process.exit(1)
  }
  return detected
}

function detectLanIpv4() {
  const interfaces = os.networkInterfaces()
  const candidates = []
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family !== "IPv4" || address.internal) {
        continue
      }
      const ip = address.address
      if (ip.startsWith("169.254.")) {
        continue
      }
      candidates.push(ip)
    }
  }
  // Prefer common LAN ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x) over VPN/benchmark ranges
  const preferred = candidates.find((ip) => {
    if (ip.startsWith("192.168.")) return true
    if (ip.startsWith("10.")) return true
    const second = parseInt(ip.split(".")[1], 10)
    if (ip.startsWith("172.") && second >= 16 && second <= 31) return true
    return false
  })
  return preferred ?? candidates[0] ?? ""
}

function startProcess(name, command, args, extraEnv = {}) {
  console.log(`[${appLabel}] starting ${name}: ${command} ${args.join(" ")}`)
  const child = spawn(command, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...extraEnv,
    },
    stdio: "inherit",
  })

  children.push({ name, child })

  child.on("error", (error) => {
    console.error(`[${appLabel}] failed to start ${name}:`, error)
    shutdown(1)
  })

  child.on("exit", (code, signal) => {
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`
      console.error(`[${appLabel}] ${name} exited unexpectedly with ${reason}`)
      shutdown(typeof code === "number" ? code : 1)
      return
    }

    const runningChildren = children.filter(
      (entry) => entry.child.exitCode === null && entry.child.signalCode === null,
    )
    if (runningChildren.length === 0) {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer)
      }
      if (forceQuitTimer) {
        clearTimeout(forceQuitTimer)
      }
      process.exit(process.exitCode ?? 0)
    }
  })

  return child
}

function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  process.exitCode = exitCode

  for (const { child } of children) {
    if (child.exitCode !== null || child.signalCode !== null) {
      continue
    }
    child.kill("SIGINT")
  }

  forceKillTimer = setTimeout(() => {
    for (const { child } of children) {
      if (child.exitCode !== null || child.signalCode !== null) {
        continue
      }
      child.kill("SIGTERM")
    }
  }, 1500)
  forceKillTimer.unref()

  forceQuitTimer = setTimeout(() => {
    for (const { child } of children) {
      if (child.exitCode !== null || child.signalCode !== null) {
        continue
      }
      child.kill("SIGKILL")
    }
  }, 4000)
  forceQuitTimer.unref()
}

process.on("SIGINT", () => shutdown(0))
process.on("SIGTERM", () => shutdown(0))

await stopExistingHostedSessions()

console.log(`[${appLabel}] repo: ${repoRoot}`)
console.log(`[${appLabel}] api:  ${apiUrl}`)
console.log(`[${appLabel}] web:  http://${browserWebHost}:${webPort}`)
if (publicHost) {
  console.log(`[${appLabel}] bind: web=${webHost} api=${serverHost}`)
}
console.log(`[${appLabel}] press Ctrl+C to stop both processes`)

startProcess(`${appLabel} API`, cargoCommand, ["run", "--manifest-path", "server/Cargo.toml"], {
  LLM_WIKI_SERVER_HOST: serverHost,
  LLM_WIKI_SERVER_PORT: serverPort,
})

startProcess(
  `${appLabel} web`,
  npmCommand,
  ["run", webScript, "--", "--host", webHost, "--port", webPort],
  {
    VITE_LLM_WIKI_SERVER_URL: apiUrl,
  },
)
