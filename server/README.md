# Hosted API Skeleton

This crate is the starting point for the Hosted Web MVP backend.

Current scope:

- Axum server bootstrap
- health/auth placeholder endpoints
- optional PostgreSQL metadata persistence with migrations
- workspace scaffolding on disk
- file tree / file read / file write / file delete
- multipart uploads into `raw/sources/`
- in-memory fallback for jobs and conversations
- keyword search over `wiki/` and `raw/sources/`
- wikilink graph construction from `wiki/*.md`
- grounded hosted chat over project files
- optional hosted LLM execution for chat when env config is present

Current limitations:

- no real auth or sessions yet
- file metadata/audit tables are not persisted yet
- job execution still runs inline in the API process; background workers are not wired yet
- search is keyword-only for now; vector search is not wired yet
- review endpoints still return explicit `not_implemented`

## Run

```bash
cargo run --manifest-path server/Cargo.toml
```

Defaults:

- bind: `127.0.0.1:8787`
- workspace root: `<repo>/server-data/workspaces`
- metadata persistence: in-memory unless Postgres is configured

Config via env:

- `LLM_WIKI_SERVER_HOST`
- `LLM_WIKI_SERVER_PORT`
- `LLM_WIKI_SERVER_WORKSPACE_ROOT`
- `LLM_WIKI_SERVER_DATABASE_URL`
- `LLM_WIKI_SERVER_DEMO_USER_ID`
- `LLM_WIKI_SERVER_DEMO_USER_EMAIL`
- `LLM_WIKI_SERVER_DEMO_USER_NAME`
- `LLM_WIKI_SERVER_LLM_PROVIDER`
- `LLM_WIKI_SERVER_LLM_MODEL`
- `LLM_WIKI_SERVER_LLM_API_KEY`
- `LLM_WIKI_SERVER_LLM_BASE_URL`
- `LLM_WIKI_SERVER_LLM_API_MODE`
- `LLM_WIKI_SERVER_LLM_MAX_TOKENS`
- `LLM_WIKI_SERVER_LLM_TEMPERATURE`

Hosted LLM behavior:

- if no hosted LLM env config is set, `/api/v1/projects/:project_id/chat`
  returns the current retrieval-grounded fallback summary
- if hosted LLM env config is set and search finds project context, the
  server calls the configured provider and stores the assistant reply
- supported provider shapes today:
  - `openai`
  - `anthropic`
  - `custom` with `chat_completions`, `responses`, or
    `anthropic_messages`

Typical examples:

```bash
# OpenAI-compatible
export LLM_WIKI_SERVER_LLM_PROVIDER=openai
export LLM_WIKI_SERVER_LLM_MODEL=gpt-4.1-mini
export LLM_WIKI_SERVER_LLM_API_KEY=...

# Custom OpenAI-compatible endpoint
export LLM_WIKI_SERVER_LLM_PROVIDER=custom
export LLM_WIKI_SERVER_LLM_BASE_URL=http://127.0.0.1:11434/v1
export LLM_WIKI_SERVER_LLM_MODEL=qwen3:8b
export LLM_WIKI_SERVER_LLM_API_MODE=chat_completions
```

When `LLM_WIKI_SERVER_DATABASE_URL` is set, the server:

- opens a Postgres pool
- runs migrations from `server/migrations/`
- persists `users`, `projects`, `project_members`, `jobs`, `job_events`, `chat_conversations`, and `chat_messages`

Without it, the server falls back to in-memory metadata so the skeleton
still runs locally without infrastructure.

## Recommended next steps

1. Replace demo auth with real sessions.
2. Persist file metadata and audit revisions in PostgreSQL.
3. Reuse Rust search/vector/file logic from `src-tauri` in a shared crate.
4. Replace inline chat execution with a real worker + LLM-backed pipeline, and implement hosted review services.
5. Replace the in-server keyword/graph copies with shared core modules.
