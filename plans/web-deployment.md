# Web Deployment Plan

**Status:** Audit + migration spec.

**Goal:** define the minimum viable path to run LLM Wiki as a deployable
web application instead of a Tauri desktop app.

**Bottom line:** the current repo can build a browser bundle, but it is
not a complete web app today. The UI layer is reusable; the runtime
layer is heavily tied to Tauri commands, local filesystem access, local
HTTP daemons, and Rust-side search/vector features.

---

## Current state

This repo is not "frontend with optional desktop extras". It is a
desktop-first architecture:

- `src/App.tsx` imports Tauri dialog, core invoke, and autostart APIs on
  the main app path.
- `src/commands/fs.ts` routes core project/file operations through
  `invoke("read_file" | "write_file" | "list_directory" | "open_project" | ...)`.
- `src/lib/project-store.ts` persists app state through
  `@tauri-apps/plugin-store`.
- `src/lib/search.ts` calls `invoke("search_project")`, so search is a
  backend feature already.
- `src/lib/embedding.ts` calls Rust vector commands
  (`vector_upsert_chunks`, `vector_search_chunks`, etc.).
- `src/lib/project-file-sync.ts` depends on Tauri event listeners and
  Rust-side file watching.
- `src/App.tsx` and `src/lib/clip-watcher.ts` talk to local daemons on
  `127.0.0.1:19827`.
- `src-tauri/src/api_server.rs` exposes a useful local HTTP API for
  files/search/graph/reviews, but explicitly returns `501` for chat.

The repo does build a web bundle:

- `package.json` has `vite build`.
- `npm run build` succeeds and emits `dist/`.

That only proves the frontend can be bundled, not that the resulting app
can replace the Tauri runtime.

---

## Feature buckets

### Reusable as-is or with light changes

- Most React UI components
- Layout system and navigation
- Markdown rendering, Mermaid, graph visualization
- LLM HTTP streaming path for normal providers
- Retrieval orchestration logic in `chat-panel.tsx`
- Deep research prompting logic
- Most state stores and pure TypeScript utilities

### Browser-replaceable

- Theme sync: keep browser theme handling, drop native window theme sync
- Settings persistence: replace plugin-store with browser storage or
  server-backed settings
- Dialog/open-url wrappers: use browser file picker, modal dialogs, and
  `window.open`
- File preview asset URLs: replace `convertFileSrc(...)` with signed or
  relative HTTP URLs

### Backend-required

- Project creation/opening against real storage
- File read/write/list/copy/delete
- Project search
- Vector indexing and vector search
- Image extraction for PDFs/Office docs
- Source folder watching and rescan
- Safe project file access control
- Any feature that currently depends on `invoke(...)`

### Desktop-only today; disable in Web MVP

- Tray and autostart
- Native "open folder" flows
- Local clip server / Chrome extension integration via `127.0.0.1:19827`
- Claude Code CLI provider
- Codex CLI provider
- Local MCP desktop integration settings
- Native close-behavior settings

---

## Minimum viable web scope

The fastest realistic Web MVP is:

- User can sign in.
- User can create a project in server-side storage.
- User can upload source files.
- User can view wiki tree, source tree, preview markdown, run search,
  open graph, run chat, and trigger ingest.
- User can use hosted LLM providers through a server-side proxy.
- User can use vector search.

The following should be deferred for v1 Web:

- Source Watch live filesystem monitoring
- Desktop clip watcher / extension-local handoff
- CLI-based providers
- Native folder-open UX
- System tray / autostart / close behavior

This gives a useful hosted product without pretending the desktop-only
features are trivial to port.

---

## Recommended architecture

### 1. Keep the frontend, add a runtime adapter layer

Create a narrow app-runtime boundary instead of importing Tauri APIs
directly from feature code.

Suggested interfaces:

```ts
interface ProjectApi {
  createProject(input: { name: string }): Promise<ProjectSummary>
  openProject(id: string): Promise<ProjectSummary>
  listFiles(projectId: string, root: "wiki" | "sources" | "all"): Promise<FileNode[]>
  readFile(projectId: string, path: string): Promise<string>
  writeFile(projectId: string, path: string, content: string): Promise<void>
  deleteFile(projectId: string, path: string): Promise<void>
  search(projectId: string, query: string): Promise<SearchResult[]>
  graph(projectId: string): Promise<GraphPayload>
}

interface AppStorage {
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T): Promise<void>
}

interface PlatformFeatures {
  pickDirectory(): Promise<string | null>
  pickFiles(): Promise<File[]>
  openExternal(url: string): Promise<void>
  fileAssetUrl(projectId: string, path: string): string
}
```

Then provide:

- `tauri-runtime.ts`
- `web-runtime.ts`

Without this separation, every new web fix will keep leaking Tauri
assumptions back into feature code.

### 2. Use HTTP APIs for all project/file/search/vector operations

There is already a partial Rust HTTP API in
`src-tauri/src/api_server.rs` with endpoints for:

- projects
- file listing
- file content
- reviews
- search
- graph
- source rescan

That makes it the best starting point for a real backend contract.

However, it is not enough by itself:

- it is currently local-only
- it assumes desktop app state and local project registry
- chat endpoint is not implemented
- write operations are not exposed as web-safe APIs

The right direction is to evolve this API into a real server surface,
not to make the browser talk to Tauri commands.

### 3. Move provider calls behind the server

Today `src/lib/llm-client.ts` and `src/lib/embedding.ts` can fall back
to browser `fetch`, but that is not good enough for production web
deployment because:

- many upstream model providers do not support browser CORS correctly
- API keys would otherwise live in the browser
- enterprise proxy/header handling is currently tied to Tauri HTTP

For web deployment, the server should proxy:

- chat completions / streaming
- embeddings
- web search provider calls when keys are server-managed

### 4. Keep server-side project storage

Do not port the project model to pure browser local storage if the goal
is a real hosted product. This app assumes a durable project filesystem
with many markdown files and raw sources.

Recommended v1 storage:

- server filesystem or object storage for project contents
- database for users, projects, permissions, settings metadata
- server-managed working directories per project

---

## Concrete migration order

### Phase 1: isolate runtime dependencies

Refactor these modules first:

- `src/commands/fs.ts`
- `src/lib/project-store.ts`
- `src/lib/project-identity.ts`
- `src/lib/search.ts`
- `src/lib/embedding.ts`
- `src/lib/project-file-sync.ts`
- `src/lib/theme.ts`

Outcome:

- feature code stops importing `@tauri-apps/*` directly
- web implementation can compile cleanly behind shared interfaces

### Phase 2: stand up a real backend API

Backend must cover:

- auth
- project CRUD
- source upload
- file tree / file content / file write
- search
- graph
- ingest trigger
- chat stream
- vector operations

Best implementation options:

1. Extract shared Rust logic from `src-tauri/src/commands/*` and
   `src-tauri/src/api_server.rs` into a reusable service crate, then
   expose it via Axum/Actix.
2. Reimplement the backend in Node only if you are willing to rewrite
   search/vector/file logic that already exists in Rust.

Option 1 is lower-risk because the hard logic already lives in Rust.

### Phase 3: ship a reduced Web MVP

Enable:

- login
- project creation
- file upload
- ingest
- search
- graph
- chat
- reviews

Disable in UI:

- autostart
- tray / close behavior
- local API/MCP desktop settings
- CLI providers
- source watch live mode
- local clip watcher

### Phase 4: restore advanced features selectively

Re-add only after MVP is stable:

- browser-friendly web clipper flow
- background ingest workers
- server-side scheduled import
- project-level watchers for mounted storage
- hosted MCP integration

---

## Expected code hot spots

These files will move first in a real web port:

- `src/App.tsx`
  Loads Tauri dialogs, autostart, native close behavior, local clip
  daemon integration, and project open flows.
- `src/commands/fs.ts`
  Central filesystem boundary. This should become an adapter, not a
  Tauri-only module.
- `src/lib/project-store.ts`
  Assumes plugin-store everywhere; replace with runtime storage.
- `src/lib/search.ts`
  Already backend-shaped; easiest candidate to move to HTTP.
- `src/lib/embedding.ts`
  Split into two concerns: external embedding HTTP and internal vector
  index API.
- `src/components/editor/file-preview.tsx`
  Depends on Tauri asset URLs for local files.
- `src/lib/project-file-sync.ts`
  Entirely desktop-oriented; disable for Web MVP.
- `src/lib/claude-cli-transport.ts`
- `src/lib/codex-cli-transport.ts`
  Desktop-only by design.

---

## Suggested backend API shape for Web MVP

The current local API is a good seed. A hosted variant should add:

```text
POST   /api/v1/auth/login
GET    /api/v1/projects
POST   /api/v1/projects
GET    /api/v1/projects/:id/files
GET    /api/v1/projects/:id/files/content?path=wiki/index.md
PUT    /api/v1/projects/:id/files/content?path=wiki/index.md
DELETE /api/v1/projects/:id/files/content?path=wiki/page.md
POST   /api/v1/projects/:id/uploads
POST   /api/v1/projects/:id/ingest
POST   /api/v1/projects/:id/search
GET    /api/v1/projects/:id/graph
GET    /api/v1/projects/:id/reviews
POST   /api/v1/projects/:id/chat
POST   /api/v1/projects/:id/sources/rescan
```

The critical missing piece versus the current local API is `chat`.
Without a backend chat endpoint, the frontend still has to assemble and
stream everything client-side, which keeps the CORS and secret-management
problems alive.

---

## What "minimal deployment" actually means

### Option A: demo site

Low effort.

- Deploy the Vite app.
- Stub project/file/search actions.
- Show screenshots or a canned sample project.

Good for marketing. Not a usable product.

### Option B: real Web MVP

Medium to high effort, but correct.

- Add real backend APIs.
- Add runtime adapters.
- Disable desktop-only features.
- Proxy model/embedding requests through the server.

This is the recommended target if the goal is an actual web product.

### Option C: keep desktop app, add hosted API later

Lowest product risk.

- Continue shipping Tauri as the primary app.
- Extract backend logic incrementally behind HTTP APIs.
- Port the frontend to web only after the backend contract is stable.

This is the safest route if you want to preserve momentum.

---

## Recommendation

Do not try to "directly deploy the current app to Vercel" and patch
errors one by one. That path will stall on filesystem access, vector
search, provider CORS, local daemons, and desktop-only settings.

The pragmatic path is:

1. keep the current desktop app working
2. extract a runtime adapter layer in the frontend
3. turn the existing Rust local API into a real backend surface
4. ship a reduced Web MVP without desktop-only features

That gives you one codebase with two runtimes instead of two separate
products fighting each other.
