create table if not exists users (
  id uuid primary key,
  email text not null unique,
  name text not null,
  avatar_url text null,
  password_hash text null,
  auth_provider text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);

create table if not exists projects (
  id uuid primary key,
  name text not null,
  slug text not null unique,
  workspace_path text not null unique,
  owner_user_id uuid not null references users(id) on delete restrict,
  status text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);

create table if not exists project_members (
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null,
  created_at timestamptz not null,
  primary key (project_id, user_id)
);

create table if not exists jobs (
  id uuid primary key,
  project_id uuid not null references projects(id) on delete cascade,
  job_type text not null,
  status text not null,
  payload_json jsonb not null default '{}'::jsonb,
  result_json jsonb null,
  error_text text null,
  started_at timestamptz null,
  finished_at timestamptz null,
  created_at timestamptz not null
);

create table if not exists job_events (
  id bigserial primary key,
  job_id uuid not null references jobs(id) on delete cascade,
  level text not null,
  message text not null,
  created_at timestamptz not null
);
