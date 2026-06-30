import { describe, expect, it } from "vitest"

import type { FileNode } from "../hosted/types"
import { resolveHostedMarkdownLink } from "./markdown-link-navigation"

function file(path: string): FileNode {
  const name = path.split("/").pop() ?? path
  return { name, path, isDir: false }
}

function dir(path: string, children: FileNode[]): FileNode {
  const name = path.split("/").pop() ?? path
  return { name, path, isDir: true, children }
}

const TREE: FileNode[] = [
  dir("wiki", [
    file("wiki/overview.md"),
    dir("wiki/entities", [file("wiki/entities/foo.md")]),
    dir("wiki/concepts", [file("wiki/concepts/bar.md")]),
    dir("wiki/sources", [file("wiki/sources/paper.md")]),
  ]),
  dir("raw", [dir("raw/sources", [file("raw/sources/report.pdf")])]),
]

describe("resolveHostedMarkdownLink", () => {
  it("resolves relative markdown links from overview", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/overview.md", "entities/foo.md")).toBe(
      "wiki/entities/foo.md",
    )
  })

  it("resolves parent-relative markdown links", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/entities/foo.md", "../concepts/bar.md")).toBe(
      "wiki/concepts/bar.md",
    )
  })

  it("resolves wikilink-style fragments to wiki files", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/overview.md", "#foo")).toBe(
      "wiki/entities/foo.md",
    )
  })

  it("resolves project-relative wiki paths", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/overview.md", "wiki/sources/paper.md")).toBe(
      "wiki/sources/paper.md",
    )
  })

  it("ignores external links", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/overview.md", "https://example.com")).toBeNull()
  })

  it("returns null when no file matches", () => {
    expect(resolveHostedMarkdownLink(TREE, "wiki/overview.md", "entities/missing.md")).toBeNull()
  })
})
