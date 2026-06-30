create table if not exists chat_conversations (
  id uuid primary key,
  project_id uuid not null references projects(id) on delete cascade,
  created_by uuid not null references users(id) on delete restrict,
  title text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);

create table if not exists chat_messages (
  id uuid primary key,
  conversation_id uuid not null references chat_conversations(id) on delete cascade,
  role text not null,
  content_text text not null,
  created_by uuid null references users(id) on delete set null,
  source_job_id uuid null references jobs(id) on delete set null,
  created_at timestamptz not null
);
