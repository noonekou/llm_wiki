import { normalizePath } from "@/lib/path-utils"

import type { FileNode } from "../hosted/types"
import { isHostedDirectory } from "../hosted/types"

function flattenFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (isHostedDirectory(node)) {
      if (node.children?.length) {
        files.push(...flattenFiles(node.children))
      }
      continue
    }
    files.push(node)
  }
  return files
}

function normalizeRelativePath(value: string): string {
  const normalized = normalizePath(value).trim()
  const segments = normalized.split("/")
  const output: string[] = []

  for (const segment of segments) {
    const part = segment.trim()
    if (!part || part === ".") {
      continue
    }
    if (part === "..") {
      output.pop()
      continue
    }
    output.push(part)
  }

  return output.join("/")
}

function dirname(path: string): string {
  const normalized = normalizeRelativePath(path)
  const lastSlash = normalized.lastIndexOf("/")
  return lastSlash >= 0 ? normalized.slice(0, lastSlash) : ""
}

function basename(path: string): string {
  const normalized = normalizeRelativePath(path)
  return normalized.slice(normalized.lastIndexOf("/") + 1)
}

function stripHashAndQuery(value: string): string {
  const hashIndex = value.indexOf("#")
  const queryIndex = value.indexOf("?")
  const end =
    hashIndex === -1
      ? queryIndex
      : queryIndex === -1
        ? hashIndex
        : Math.min(hashIndex, queryIndex)
  return end === -1 ? value : value.slice(0, end)
}

function decodeHref(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function hasScheme(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)
}

function normalizeSlashes(value: string): string {
  return normalizePath(value).trim()
}

function ensureMarkdownCandidate(path: string): string[] {
  const normalized = normalizeRelativePath(path)
  if (!normalized) {
    return []
  }
  if (/\.[a-z0-9]+$/i.test(normalized)) {
    return [normalized]
  }
  return [normalized, `${normalized}.md`]
}

function isProjectRelative(path: string): boolean {
  return (
    path === "purpose.md" ||
    path === "schema.md" ||
    path.startsWith("wiki/") ||
    path.startsWith("raw/")
  )
}

function findExistingPath(paths: string[], candidates: string[]): string | null {
  for (const candidate of candidates) {
    const direct = paths.find((path) => path === candidate)
    if (direct) {
      return direct
    }
  }

  const lowerPaths = new Map(paths.map((path) => [path.toLowerCase(), path]))
  for (const candidate of candidates) {
    const match = lowerPaths.get(candidate.toLowerCase())
    if (match) {
      return match
    }
  }

  return null
}

function resolveWikiFragment(paths: string[], target: string): string | null {
  const trimmed = decodeHref(target).trim()
  if (!trimmed) {
    return null
  }

  if (trimmed.includes("/")) {
    const normalized = normalizeRelativePath(trimmed)
    const candidates = [
      ...ensureMarkdownCandidate(normalized),
      ...(!normalized.startsWith("wiki/") ? ensureMarkdownCandidate(`wiki/${normalized}`) : []),
    ]
    return findExistingPath(paths, candidates)
  }

  const filename = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`
  return (
    paths.find(
      (path) => path.startsWith("wiki/") && basename(path).toLowerCase() === filename.toLowerCase(),
    ) ?? null
  )
}

export function resolveHostedMarkdownLink(
  tree: FileNode[],
  currentFilePath: string,
  href: string,
): string | null {
  const decodedHref = decodeHref(href.trim())
  if (!decodedHref) {
    return null
  }

  const paths = flattenFiles(tree).map((node) => normalizeRelativePath(node.path))

  if (decodedHref.startsWith("#")) {
    return resolveWikiFragment(paths, decodedHref.slice(1))
  }

  if (hasScheme(decodedHref)) {
    return null
  }

  const withoutDecorations = stripHashAndQuery(decodedHref).replace(/^\/+/, "")
  const hrefWithSlashes = normalizeSlashes(withoutDecorations)
  if (!hrefWithSlashes) {
    return null
  }

  const candidateBase = isProjectRelative(hrefWithSlashes)
    ? normalizeRelativePath(hrefWithSlashes)
    : normalizeRelativePath(`${dirname(currentFilePath)}/${hrefWithSlashes}`)

  return findExistingPath(paths, ensureMarkdownCandidate(candidateBase))
}
