# Hosted Web MVP Spec

**Status:** implementation spec.

**Goal:** ship a browser-usable hosted version of LLM Wiki with basic
multi-user project management, upload, ingest, search, graph, review,
and chat.

**Non-goals for v1:**

- Real-time collaborative editing of the same markdown file
- Desktop-only integrations: tray, autostart, clip daemon, local MCP UI
- Source Watch live filesystem monitoring
- Claude Code CLI / Codex CLI providers
- Multi-region storage and advanced tenancy isolation

---

## Product scope

The Hosted Web MVP supports:

- user auth
- project creation
- project member management
- file upload to `raw/sources/`
- wiki/source file browsing
- markdown preview
- search
- knowledge graph viewing
- review queue resolution
- chat against the project
- ingest / rescan / reindex jobs
- activity and job status tracking

It does **not** support:

- simultaneous editing of the same document with live cursors
- arbitrary local-folder mounting from the browser
- desktop-native file watcher semantics

---

## Core architecture decision

### Preserve the project-on-disk layout

The current app and Rust logic assume a real project directory:

- `purpose.md`
- `schema.md`
- `wiki/`
- `raw/sources/`
- `.llm-wiki/`

For the fastest Hosted Web MVP, keep that layout on the server.

### Hosted runtime model

- Each project has a **server-side workspace directory** on persistent
  storage.
- The backend exposes HTTP APIs over that workspace.
- Background workers run ingest/search/graph/reindex against that same
  workspace using shared Rust logic.
- PostgreSQL stores users, permissions, jobs, chat metadata, and audit
  state.

This is the least risky path because it preserves compatibility with the
existing filesystem-based Rust implementation.

### Storage recommendation for v1

- **Primary:** mounted persistent volume / server filesystem
- **Database:** PostgreSQL
- **Optional later:** object storage mirror for backups and portability

Do not start by forcing the project into pure database rows or pure
browser storage. That would create unnecessary rewrite pressure.

---

## Roles and permissions

Minimal roles:

- `owner`: full control, can delete project and manage members
- `editor`: can upload, edit, ingest, chat, search, resolve reviews
- `reviewer`: read + review actions, but no schema/purpose/admin changes
- `viewer`: read/search/graph/chat only

Permission model for v1:

- project membership is explicit
- every request is scoped to a project
- file write APIs reject `viewer`
- member management APIs require `owner`

---

## Data model

### 1. Users and membership

#### `users`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `email` | text unique | lowercased |
| `name` | text | display name |
| `avatar_url` | text nullable | |
| `password_hash` | text nullable | nullable if external auth |
| `auth_provider` | text | `password`, `google`, `github`, etc. |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

#### `projects`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | public project id |
| `name` | text | |
| `slug` | text unique | URL-safe |
| `workspace_path` | text unique | server-side absolute path |
| `owner_user_id` | uuid fk users | convenience owner pointer |
| `status` | text | `active`, `archived`, `deleted` |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

#### `project_members`

| column | type | notes |
|---|---|---|
| `project_id` | uuid fk projects | |
| `user_id` | uuid fk users | |
| `role` | text | `owner`, `editor`, `reviewer`, `viewer` |
| `invited_by` | uuid fk users nullable | |
| `created_at` | timestamptz | |

Unique key: `(project_id, user_id)`

### 2. File index and revisions

The filesystem remains the source of truth, but the DB should cache file
metadata for fast UI listing, optimistic locking, and audit.

#### `project_files`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `project_id` | uuid fk projects | |
| `path` | text | project-relative, normalized |
| `kind` | text | `wiki`, `source`, `system`, `asset` |
| `mime_type` | text nullable | |
| `size_bytes` | bigint | |
| `content_sha256` | text nullable | |
| `revision` | bigint | monotonic, for optimistic concurrency |
| `deleted_at` | timestamptz nullable | soft delete for audit |
| `updated_by` | uuid fk users nullable | |
| `updated_at` | timestamptz | |
| `created_at` | timestamptz | |

Unique key: `(project_id, path)`

#### `file_revisions`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `file_id` | uuid fk project_files | |
| `revision` | bigint | copy of file revision |
| `content_sha256` | text | |
| `storage_ref` | text nullable | path to snapshot or diff blob |
| `change_type` | text | `create`, `update`, `delete` |
| `changed_by` | uuid fk users nullable | system if job-driven |
| `source_job_id` | uuid fk jobs nullable | |
| `created_at` | timestamptz | |

For v1, snapshots can be limited to wiki/system files only. Raw source
files can rely on immutable uploads plus revision metadata.

### 3. Uploads and async jobs

#### `uploads`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `project_id` | uuid fk projects | |
| `file_path` | text | target path under `raw/sources/` |
| `mime_type` | text nullable | |
| `size_bytes` | bigint | |
| `content_sha256` | text | |
| `uploaded_by` | uuid fk users | |
| `created_at` | timestamptz | |

#### `jobs`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `project_id` | uuid fk projects | |
| `type` | text | `ingest`, `rescan`, `reindex`, `chat`, `deep-research` |
| `status` | text | `queued`, `running`, `succeeded`, `failed`, `cancelled` |
| `triggered_by` | uuid fk users nullable | |
| `payload_json` | jsonb | job-specific input |
| `result_json` | jsonb nullable | summary output |
| `error_text` | text nullable | |
| `started_at` | timestamptz nullable | |
| `finished_at` | timestamptz nullable | |
| `created_at` | timestamptz | |

#### `job_events`

| column | type | notes |
|---|---|---|
| `id` | bigserial pk | |
| `job_id` | uuid fk jobs | |
| `level` | text | `info`, `warn`, `error`, `progress` |
| `message` | text | |
| `detail_json` | jsonb nullable | |
| `created_at` | timestamptz | |

This replaces the desktop-only "watch a local queue file" model with a
browser-friendly job/event stream.

### 4. Review system

#### `review_items`

Maps closely to the current frontend store.

| column | type | notes |
|---|---|---|
| `id` | text pk | keep stable compatibility if useful |
| `project_id` | uuid fk projects | |
| `type` | text | `contradiction`, `duplicate`, `missing-page`, `confirm`, `suggestion` |
| `title` | text | |
| `description` | text | |
| `source_path` | text nullable | |
| `affected_pages_json` | jsonb nullable | string[] |
| `search_queries_json` | jsonb nullable | string[] |
| `options_json` | jsonb | action options |
| `resolved` | boolean | |
| `resolved_action` | text nullable | |
| `resolved_by` | uuid fk users nullable | |
| `resolved_at` | timestamptz nullable | |
| `created_at` | timestamptz | |
| `source_job_id` | uuid fk jobs nullable | |

### 5. Chat and references

#### `chat_conversations`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `project_id` | uuid fk projects | |
| `created_by` | uuid fk users | |
| `title` | text | |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

#### `chat_messages`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `conversation_id` | uuid fk chat_conversations | |
| `role` | text | `user`, `assistant`, `system` |
| `content_text` | text | |
| `images_json` | jsonb nullable | attached image metadata |
| `created_by` | uuid fk users nullable | null for assistant/system |
| `source_job_id` | uuid fk jobs nullable | chat stream job |
| `created_at` | timestamptz | |

#### `chat_message_references`

| column | type | notes |
|---|---|---|
| `id` | bigserial pk | |
| `message_id` | uuid fk chat_messages | assistant message |
| `title` | text | |
| `path` | text nullable | internal wiki path |
| `kind` | text | `wiki` or `external` |
| `source` | text nullable | external source display |
| `url` | text nullable | |
| `snippet` | text nullable | |

### 6. Activity feed

#### `activity_events`

| column | type | notes |
|---|---|---|
| `id` | bigserial pk | |
| `project_id` | uuid fk projects | |
| `actor_user_id` | uuid fk users nullable | |
| `event_type` | text | e.g. `file.uploaded`, `job.finished`, `review.resolved` |
| `entity_type` | text nullable | `file`, `job`, `review`, `conversation` |
| `entity_id` | text nullable | |
| `summary` | text | |
| `detail_json` | jsonb nullable | |
| `created_at` | timestamptz | |

This powers the collaboration-management layer without requiring complex
real-time collaboration on file bodies.

---

## File model and concurrency

### Source of truth

For v1:

- filesystem workspace is authoritative for file contents
- `project_files` is an indexed cache plus locking/audit metadata

### Editing model

Use **optimistic concurrency**:

- `GET file content` returns `revision`
- `PUT file content` requires `expectedRevision`
- if mismatch: return `409 conflict`

This is enough for a Hosted Web MVP and much simpler than CRDT.

### Write policy

Allowed in v1:

- `purpose.md`
- `schema.md`
- `wiki/**/*.md`
- selected `.llm-wiki/` generated files via internal jobs only

Browser clients should not edit arbitrary internal state files.

---

## HTTP API contract

All endpoints are project-scoped and require session auth except login.

### Auth

#### `POST /api/v1/auth/login`

Request:

```json
{
  "email": "user@example.com",
  "password": "secret"
}
```

Response:

```json
{
  "ok": true,
  "user": {
    "id": "uuid",
    "email": "user@example.com",
    "name": "User"
  }
}
```

#### `POST /api/v1/auth/logout`

#### `GET /api/v1/me`

### Projects

#### `GET /api/v1/projects`

Returns projects visible to the current user.

#### `POST /api/v1/projects`

Request:

```json
{
  "name": "My Research Wiki"
}
```

Creates:

- db project row
- workspace directory
- initial files: `purpose.md`, `schema.md`, `wiki/index.md`, `wiki/log.md`, `.llm-wiki/project.json`

#### `GET /api/v1/projects/:projectId`

#### `GET /api/v1/projects/:projectId/members`

#### `POST /api/v1/projects/:projectId/members`

Request:

```json
{
  "userId": "uuid",
  "role": "editor"
}
```

#### `PATCH /api/v1/projects/:projectId/members/:userId`

#### `DELETE /api/v1/projects/:projectId/members/:userId`

### Files

#### `GET /api/v1/projects/:projectId/files?root=wiki|sources|all&recursive=true`

Returns file tree metadata.

#### `GET /api/v1/projects/:projectId/files/content?path=wiki/index.md`

Response:

```json
{
  "ok": true,
  "path": "wiki/index.md",
  "content": "# Wiki Index\n",
  "revision": 7,
  "mimeType": "text/markdown"
}
```

#### `PUT /api/v1/projects/:projectId/files/content?path=wiki/index.md`

Request:

```json
{
  "content": "# Updated\n",
  "expectedRevision": 7
}
```

Responses:

- `200`: saved, returns new revision
- `409`: revision mismatch

#### `DELETE /api/v1/projects/:projectId/files/content?path=wiki/page.md`

Soft-delete metadata + remove file from workspace.

### Uploads

#### `POST /api/v1/projects/:projectId/uploads`

Multipart upload.

Rules:

- only writes under `raw/sources/`
- server normalizes filename/path
- duplicate names resolve through the existing collision policy

Response:

```json
{
  "ok": true,
  "uploaded": [
    {
      "path": "raw/sources/papers/doc.pdf",
      "sizeBytes": 12345,
      "sha256": "..."
    }
  ]
}
```

### Search and graph

#### `POST /api/v1/projects/:projectId/search`

Request:

```json
{
  "query": "knowledge graph relevance",
  "topK": 20
}
```

Reuse the current Rust search implementation.

#### `GET /api/v1/projects/:projectId/graph`

Returns graph nodes/edges and optional filters later.

### Review

#### `GET /api/v1/projects/:projectId/reviews?resolved=false&type=duplicate&limit=100`

#### `POST /api/v1/projects/:projectId/reviews/:reviewId/resolve`

Request:

```json
{
  "action": "merge"
}
```

#### `POST /api/v1/projects/:projectId/reviews/:reviewId/dismiss`

### Chat

#### `GET /api/v1/projects/:projectId/conversations`

#### `POST /api/v1/projects/:projectId/conversations`

#### `GET /api/v1/projects/:projectId/conversations/:conversationId/messages`

#### `POST /api/v1/projects/:projectId/chat`

This endpoint is the main missing piece versus the current local API.

Request:

```json
{
  "conversationId": "uuid",
  "message": {
    "content": "Summarize the key themes.",
    "images": []
  },
  "options": {
    "useWebSearch": false,
    "useAnyTxtSearch": false
  }
}
```

Behavior:

- persist user message
- enqueue or directly start a chat job
- run the existing retrieval + prompt assembly pipeline server-side
- stream assistant tokens to the browser
- persist final assistant message + references

Streaming transport for v1:

- SSE is preferred
- WebSocket is optional later

Recommended split:

- `POST /chat` creates a running chat job and returns stream id
- `GET /jobs/:jobId/stream` streams SSE events

or

- `POST /chat/stream` directly returns SSE

Either is fine. The job-based variant is easier to observe and retry.

### Jobs

#### `POST /api/v1/projects/:projectId/jobs/ingest`

Request:

```json
{
  "paths": [
    "raw/sources/papers/doc.pdf"
  ]
}
```

#### `POST /api/v1/projects/:projectId/jobs/rescan`

#### `POST /api/v1/projects/:projectId/jobs/reindex`

#### `GET /api/v1/projects/:projectId/jobs`

#### `GET /api/v1/projects/:projectId/jobs/:jobId`

#### `GET /api/v1/projects/:projectId/jobs/:jobId/events`

#### `GET /api/v1/projects/:projectId/events/stream`

SSE stream for activity + job progress.

---

## Worker model

### Responsibilities

Background worker executes:

- ingest
- source preprocess
- image extraction / captioning
- vector embedding
- graph rebuild if needed
- deep research

### Job execution rules

- one active ingest-like job per project at a time
- chat jobs may run concurrently with read-only operations
- write-heavy jobs should take a per-project mutex

This mirrors the current desktop queue assumptions and avoids file-level
race conditions in the shared workspace.

---

## Backend implementation guidance

### Recommendation

Use **Rust backend** for Hosted Web MVP.

Why:

- existing file/search/vector logic already lives in Rust
- current local API server and Tauri commands are close to backend code
- reusing this logic minimizes behavioral drift between desktop and hosted

### Target structure

- `crates/core` or equivalent
  - filesystem project ops
  - search
  - vector ops
  - graph build
  - review loading/writing
  - ingest orchestration
- `crates/server`
  - Axum HTTP server
  - auth/session
  - DB integration
  - SSE endpoints
- optional `crates/worker`
  - async job runner

The current `src-tauri/src/api_server.rs` should be treated as a seed,
not the final hosted server.

---

## Frontend adaptation

### Required first refactor

Introduce a runtime interface and replace Tauri-direct imports in:

- `src/commands/fs.ts`
- `src/lib/project-store.ts`
- `src/lib/project-identity.ts`
- `src/lib/search.ts`
- `src/lib/embedding.ts`
- `src/lib/project-file-sync.ts`
- `src/lib/theme.ts`

Provide:

- `tauri-runtime.ts`
- `web-runtime.ts`

### Web-specific UX changes

- file open becomes upload/select in browser
- no "open project folder"
- settings hide desktop-only controls
- job progress panel reads from job APIs / SSE
- file conflicts show revision mismatch dialogs

---

## Milestones

### Milestone 1: backend skeleton + auth + projects

Deliver:

- user auth
- project CRUD
- project membership
- workspace creation
- file listing and file content read
- frontend runtime adapter skeleton

Exit criteria:

- user can log in and open a hosted project in the browser
- wiki tree and source tree render from backend data

### Milestone 2: browser editing + uploads

Deliver:

- file read/write with optimistic locking
- uploads to `raw/sources/`
- activity events for file writes/uploads

Exit criteria:

- user can edit `purpose.md`, `schema.md`, wiki markdown files
- user can upload source files from browser

### Milestone 3: ingest + jobs + search + graph

Deliver:

- async job queue
- ingest endpoint
- job events API
- search endpoint
- graph endpoint

Exit criteria:

- uploaded sources can be ingested from the browser
- search and graph work on hosted projects

### Milestone 4: hosted chat + review

Deliver:

- conversations/messages persistence
- chat streaming API
- persisted references
- review list + resolve actions

Exit criteria:

- user can ask project questions in browser and see cited references
- user can resolve review items

### Milestone 5: collaboration hardening

Deliver:

- member management UI
- role-gated permissions
- audit/activity feed
- retries/cancellation for jobs
- conflict UX polish

Exit criteria:

- multiple users can collaborate on the same hosted project safely

---

## Recommended v1 cut list

If schedule is tight, cut these first:

- external search in chat
- image upload in chat messages
- review comments
- file revision snapshots for raw sources
- deep research UI
- granular activity filtering

Do **not** cut:

- optimistic locking
- job model
- role checks
- server-side chat execution

Those are structural, not optional.

---

## Summary

Hosted Web MVP is feasible if implemented as:

- browser frontend
- Rust-backed hosted API
- server-side project workspace
- PostgreSQL metadata
- async job runner
- optimistic file concurrency

The fastest path is to preserve the existing project filesystem model
and move execution to the server, not to redesign the product around
browser-local storage or real-time collaborative text editing.
