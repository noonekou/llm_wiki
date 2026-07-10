use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::{
    config::{Config, HostedLlmConfig, HostedLlmConfigFile},
    error::ApiError,
    models::{
        ChatMessage, ConversationSummary, HostedJob, HostedProject, JobEvent, JobStatus,
        JobSummary, JobType, ProjectMember, ProjectRole, ProjectStatus, ProjectSummary,
        UserSummary,
    },
};

pub struct AppState {
    pub config: Config,
    pub db_pool: Option<PgPool>,
    pub projects: RwLock<HashMap<Uuid, HostedProject>>,
    pub file_revisions: RwLock<HashMap<String, u64>>,
    /// LLM config saved via the web UI (overrides config.hosted_llm when not from env vars)
    pub settings_llm: RwLock<Option<HostedLlmConfig>>,
    pub jobs: RwLock<HashMap<Uuid, HostedJob>>,
    pub conversations: RwLock<HashMap<Uuid, ConversationSummary>>,
    pub messages: RwLock<HashMap<Uuid, Vec<ChatMessage>>>,
    job_event_counter: RwLock<u64>,
}

impl AppState {
    pub async fn new(config: Config, db_pool: Option<PgPool>) -> Result<Self, ApiError> {
        let state = Self {
            config,
            db_pool,
            projects: RwLock::new(HashMap::new()),
            file_revisions: RwLock::new(HashMap::new()),
            settings_llm: RwLock::new(None),
            jobs: RwLock::new(HashMap::new()),
            conversations: RwLock::new(HashMap::new()),
            messages: RwLock::new(HashMap::new()),
            job_event_counter: RwLock::new(0),
        };
        state.load_local_metadata().await?;
        state.load_settings_llm().await;
        state.ensure_demo_user().await?;
        Ok(state)
    }

    pub fn metadata_backend(&self) -> &'static str {
        if self.db_pool.is_some() {
            "postgres"
        } else {
            "local-file"
        }
    }

    pub fn current_user(&self) -> UserSummary {
        UserSummary {
            id: self.config.demo_user_id,
            email: self.config.demo_user_email.clone(),
            name: self.config.demo_user_name.clone(),
        }
    }

    pub async fn create_project(&self, name: String) -> Result<ProjectSummary, ApiError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(ApiError::BadRequest("project name is required".to_string()));
        }

        let now = Utc::now();
        let id = Uuid::new_v4();
        let slug_base = slugify(trimmed);
        let slug = format!(
            "{}-{}",
            if slug_base.is_empty() {
                "project"
            } else {
                slug_base.as_str()
            },
            &id.to_string()[..8]
        );
        let workspace_dir = self.config.workspace_root.join(id.to_string());
        scaffold_workspace(&workspace_dir).await?;

        let owner = self.current_user();
        let summary = ProjectSummary {
            id,
            name: trimmed.to_string(),
            slug,
            workspace_path: workspace_dir.display().to_string(),
            owner_user_id: owner.id,
            status: ProjectStatus::Active,
            created_at: now,
            updated_at: now,
        };

        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into projects (id, name, slug, workspace_path, owner_user_id, status, created_at, updated_at)
                values ($1, $2, $3, $4, $5, $6, $7, $8)
                "#,
            )
            .bind(summary.id)
            .bind(&summary.name)
            .bind(&summary.slug)
            .bind(&summary.workspace_path)
            .bind(summary.owner_user_id)
            .bind(summary.status.as_db_str())
            .bind(summary.created_at)
            .bind(summary.updated_at)
            .execute(pool)
            .await
            .map_err(db_err)?;

            sqlx::query(
                r#"
                insert into project_members (project_id, user_id, role, created_at)
                values ($1, $2, $3, $4)
                on conflict (project_id, user_id) do update set role = excluded.role
                "#,
            )
            .bind(summary.id)
            .bind(owner.id)
            .bind(ProjectRole::Owner.as_db_str())
            .bind(now)
            .execute(pool)
            .await
            .map_err(db_err)?;
        } else {
            let project = HostedProject {
                summary: summary.clone(),
                workspace_dir,
                members: vec![ProjectMember {
                    user_id: owner.id,
                    role: ProjectRole::Owner,
                    created_at: now,
                }],
            };

            self.projects.write().await.insert(id, project);
            self.persist_local_metadata().await?;
        }
        Ok(summary)
    }

    pub async fn delete_project(&self, project_id: Uuid) -> Result<(), ApiError> {
        let project = self.project(project_id).await?;

        if let Some(pool) = &self.db_pool {
            sqlx::query("delete from projects where id = $1")
                .bind(project_id)
                .execute(pool)
                .await
                .map_err(db_err)?;
            self.clear_project_runtime_state(project_id).await?;
        } else {
            {
                let mut projects = self.projects.write().await;
                projects
                    .remove(&project_id)
                    .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))?;
            }
            self.clear_project_runtime_state(project_id).await?;
            self.persist_local_metadata().await?;
        }

        if let Err(error) = tokio::fs::remove_dir_all(&project.workspace_dir).await {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "[delete_project] failed to remove workspace {}: {error}",
                    project.workspace_dir.display()
                );
            }
        }

        Ok(())
    }

    pub async fn project(&self, project_id: Uuid) -> Result<HostedProject, ApiError> {
        if let Some(pool) = &self.db_pool {
            let row = sqlx::query(
                r#"
                select id, name, slug, workspace_path, owner_user_id, status, created_at, updated_at
                from projects
                where id = $1
                "#,
            )
            .bind(project_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))?;
            let summary = project_summary_from_row(&row)?;
            let workspace_dir = PathBuf::from(&summary.workspace_path);
            let members = self.list_members(project_id).await?;
            return Ok(HostedProject {
                summary,
                workspace_dir,
                members,
            });
        }
        self.projects
            .read()
            .await
            .get(&project_id)
            .cloned()
            .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))
    }

    pub async fn list_projects(&self) -> Result<Vec<ProjectSummary>, ApiError> {
        if let Some(pool) = &self.db_pool {
            let rows = sqlx::query(
                r#"
                select id, name, slug, workspace_path, owner_user_id, status, created_at, updated_at
                from projects
                order by updated_at desc, created_at desc
                "#,
            )
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut projects = Vec::with_capacity(rows.len());
            for row in rows {
                projects.push(project_summary_from_row(&row)?);
            }
            return Ok(projects);
        }
        self.projects
            .read()
            .await
            .values()
            .map(|project| project.summary.clone())
            .collect::<Vec<_>>()
            .pipe(Ok)
    }

    pub async fn list_members(&self, project_id: Uuid) -> Result<Vec<ProjectMember>, ApiError> {
        if let Some(pool) = &self.db_pool {
            let rows = sqlx::query(
                r#"
                select user_id, role, created_at
                from project_members
                where project_id = $1
                order by created_at asc
                "#,
            )
            .bind(project_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut members = Vec::with_capacity(rows.len());
            for row in rows {
                let role_raw: String = row.try_get("role").map_err(db_err)?;
                let role = ProjectRole::from_db_str(&role_raw).ok_or_else(|| {
                    ApiError::Internal(format!("invalid project role in db: {role_raw}"))
                })?;
                members.push(ProjectMember {
                    user_id: row.try_get("user_id").map_err(db_err)?,
                    role,
                    created_at: row.try_get("created_at").map_err(db_err)?,
                });
            }
            return Ok(members);
        }
        self.projects
            .read()
            .await
            .get(&project_id)
            .map(|project| project.members.clone())
            .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))
    }

    pub async fn add_or_update_member(
        &self,
        project_id: Uuid,
        user_id: Uuid,
        role: ProjectRole,
    ) -> Result<Vec<ProjectMember>, ApiError> {
        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into project_members (project_id, user_id, role, created_at)
                values ($1, $2, $3, $4)
                on conflict (project_id, user_id)
                do update set role = excluded.role
                "#,
            )
            .bind(project_id)
            .bind(user_id)
            .bind(role.as_db_str())
            .bind(Utc::now())
            .execute(pool)
            .await
            .map_err(db_err)?;
            sqlx::query("update projects set updated_at = $2 where id = $1")
                .bind(project_id)
                .bind(Utc::now())
                .execute(pool)
                .await
                .map_err(db_err)?;
            return self.list_members(project_id).await;
        }
        let mut projects = self.projects.write().await;
        let project = projects
            .get_mut(&project_id)
            .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))?;
        if let Some(existing) = project
            .members
            .iter_mut()
            .find(|member| member.user_id == user_id)
        {
            existing.role = role;
        } else {
            project.members.push(ProjectMember {
                user_id,
                role,
                created_at: Utc::now(),
            });
        }
        project.summary.updated_at = Utc::now();
        let members = project.members.clone();
        drop(projects);
        self.persist_local_metadata().await?;
        Ok(members)
    }

    pub async fn delete_member(
        &self,
        project_id: Uuid,
        user_id: Uuid,
    ) -> Result<Vec<ProjectMember>, ApiError> {
        if let Some(pool) = &self.db_pool {
            sqlx::query("delete from project_members where project_id = $1 and user_id = $2")
                .bind(project_id)
                .bind(user_id)
                .execute(pool)
                .await
                .map_err(db_err)?;
            sqlx::query("update projects set updated_at = $2 where id = $1")
                .bind(project_id)
                .bind(Utc::now())
                .execute(pool)
                .await
                .map_err(db_err)?;
            return self.list_members(project_id).await;
        }
        let mut projects = self.projects.write().await;
        let project = projects
            .get_mut(&project_id)
            .ok_or_else(|| ApiError::NotFound(format!("unknown project: {project_id}")))?;
        project.members.retain(|member| member.user_id != user_id);
        project.summary.updated_at = Utc::now();
        let members = project.members.clone();
        drop(projects);
        self.persist_local_metadata().await?;
        Ok(members)
    }

    async fn clear_project_runtime_state(&self, project_id: Uuid) -> Result<(), ApiError> {
        let revision_prefix = format!("{project_id}:");
        let conversation_ids = self
            .conversations
            .read()
            .await
            .values()
            .filter(|conversation| conversation.project_id == project_id)
            .map(|conversation| conversation.id)
            .collect::<HashSet<_>>();

        self.file_revisions
            .write()
            .await
            .retain(|key, _| !key.starts_with(&revision_prefix));
        self.jobs
            .write()
            .await
            .retain(|_, job| job.summary.project_id != project_id);
        self.conversations
            .write()
            .await
            .retain(|_, conversation| conversation.project_id != project_id);
        self.messages
            .write()
            .await
            .retain(|conversation_id, _| !conversation_ids.contains(conversation_id));

        Ok(())
    }

    pub async fn next_revision(&self, project_id: Uuid, rel_path: &str) -> u64 {
        let key = format!("{project_id}:{rel_path}");
        let mut revisions = self.file_revisions.write().await;
        let entry = revisions.entry(key).or_insert(0);
        *entry += 1;
        let revision = *entry;
        drop(revisions);
        let _ = self.persist_local_metadata().await;
        revision
    }

    pub async fn current_revision(&self, project_id: Uuid, rel_path: &str) -> u64 {
        let key = format!("{project_id}:{rel_path}");
        self.file_revisions
            .read()
            .await
            .get(&key)
            .copied()
            .unwrap_or(1)
    }

    pub async fn create_job(
        &self,
        project_id: Uuid,
        job_type: JobType,
        payload_json: serde_json::Value,
    ) -> Result<HostedJob, ApiError> {
        let now = Utc::now();
        let id = Uuid::new_v4();
        let event = JobEvent {
            id: self.next_job_event_id().await,
            level: "info".to_string(),
            message: format!("{job_type:?} job created"),
            created_at: now,
        };
        let hosted = HostedJob {
            summary: JobSummary {
                id,
                project_id,
                job_type,
                status: JobStatus::Queued,
                payload_json,
                result_json: None,
                error_text: None,
                started_at: None,
                finished_at: None,
                created_at: now,
            },
            events: vec![event],
        };
        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into jobs (id, project_id, job_type, status, payload_json, result_json, error_text, started_at, finished_at, created_at)
                values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                "#,
            )
            .bind(hosted.summary.id)
            .bind(hosted.summary.project_id)
            .bind(hosted.summary.job_type.as_db_str())
            .bind(hosted.summary.status.as_db_str())
            .bind(&hosted.summary.payload_json)
            .bind(&hosted.summary.result_json)
            .bind(&hosted.summary.error_text)
            .bind(hosted.summary.started_at)
            .bind(hosted.summary.finished_at)
            .bind(hosted.summary.created_at)
            .execute(pool)
            .await
            .map_err(db_err)?;
            sqlx::query(
                r#"
                insert into job_events (job_id, level, message, created_at)
                values ($1, $2, $3, $4)
                "#,
            )
            .bind(hosted.summary.id)
            .bind(&hosted.events[0].level)
            .bind(&hosted.events[0].message)
            .bind(hosted.events[0].created_at)
            .execute(pool)
            .await
            .map_err(db_err)?;
        } else {
            self.jobs.write().await.insert(id, hosted.clone());
            self.persist_local_metadata().await?;
        }
        Ok(hosted)
    }

    pub async fn list_jobs(&self, project_id: Uuid) -> Result<Vec<JobSummary>, ApiError> {
        if let Some(pool) = &self.db_pool {
            let rows = sqlx::query(
                r#"
                select id, project_id, job_type, status, payload_json, result_json, error_text, started_at, finished_at, created_at
                from jobs
                where project_id = $1
                order by created_at desc
                "#,
            )
            .bind(project_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut jobs = Vec::with_capacity(rows.len());
            for row in rows {
                jobs.push(job_summary_from_row(&row)?);
            }
            return Ok(jobs);
        }
        let mut jobs = self
            .jobs
            .read()
            .await
            .values()
            .filter(|job| job.summary.project_id == project_id)
            .map(|job| job.summary.clone())
            .collect::<Vec<_>>();
        jobs.sort_by(|left, right| right.created_at.cmp(&left.created_at));
        Ok(jobs)
    }

    pub async fn job(&self, job_id: Uuid) -> Result<HostedJob, ApiError> {
        if let Some(pool) = &self.db_pool {
            let row = sqlx::query(
                r#"
                select id, project_id, job_type, status, payload_json, result_json, error_text, started_at, finished_at, created_at
                from jobs
                where id = $1
                "#,
            )
            .bind(job_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))?;
            let summary = job_summary_from_row(&row)?;
            let rows = sqlx::query(
                r#"
                select id, level, message, created_at
                from job_events
                where job_id = $1
                order by id asc
                "#,
            )
            .bind(job_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut events = Vec::with_capacity(rows.len());
            for row in rows {
                events.push(JobEvent {
                    id: row.try_get::<i64, _>("id").map_err(db_err)? as u64,
                    level: row.try_get("level").map_err(db_err)?,
                    message: row.try_get("message").map_err(db_err)?,
                    created_at: row.try_get("created_at").map_err(db_err)?,
                });
            }
            return Ok(HostedJob { summary, events });
        }
        self.jobs
            .read()
            .await
            .get(&job_id)
            .cloned()
            .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))
    }

    pub async fn job_for_project(
        &self,
        project_id: Uuid,
        job_id: Uuid,
    ) -> Result<HostedJob, ApiError> {
        let job = self.job(job_id).await?;
        if job.summary.project_id != project_id {
            return Err(ApiError::NotFound(format!(
                "unknown job for project {project_id}: {job_id}"
            )));
        }
        Ok(job)
    }

    pub async fn append_job_event(
        &self,
        job_id: Uuid,
        level: impl Into<String>,
        message: impl Into<String>,
    ) -> Result<JobEvent, ApiError> {
        let event = JobEvent {
            id: self.next_job_event_id().await,
            level: level.into(),
            message: message.into(),
            created_at: Utc::now(),
        };

        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into job_events (job_id, level, message, created_at)
                values ($1, $2, $3, $4)
                "#,
            )
            .bind(job_id)
            .bind(&event.level)
            .bind(&event.message)
            .bind(event.created_at)
            .execute(pool)
            .await
            .map_err(db_err)?;
        } else {
            let mut jobs = self.jobs.write().await;
            let job = jobs
                .get_mut(&job_id)
                .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))?;
            job.events.push(event.clone());
            drop(jobs);
            self.persist_local_metadata().await?;
        }

        Ok(event)
    }

    pub async fn mark_job_running(
        &self,
        job_id: Uuid,
        message: impl Into<String>,
    ) -> Result<JobSummary, ApiError> {
        let now = Utc::now();
        let summary = if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                update jobs
                set status = $2,
                    started_at = coalesce(started_at, $3)
                where id = $1
                "#,
            )
            .bind(job_id)
            .bind(JobStatus::Running.as_db_str())
            .bind(now)
            .execute(pool)
            .await
            .map_err(db_err)?;
            self.job(job_id).await?.summary
        } else {
            let mut jobs = self.jobs.write().await;
            let job = jobs
                .get_mut(&job_id)
                .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))?;
            job.summary.status = JobStatus::Running;
            if job.summary.started_at.is_none() {
                job.summary.started_at = Some(now);
            }
            job.summary.clone()
        };
        let _ = self.append_job_event(job_id, "progress", message).await?;
        Ok(summary)
    }

    pub async fn mark_job_succeeded(
        &self,
        job_id: Uuid,
        result_json: serde_json::Value,
        message: impl Into<String>,
    ) -> Result<JobSummary, ApiError> {
        let now = Utc::now();
        let summary = if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                update jobs
                set status = $2,
                    result_json = $3,
                    error_text = null,
                    started_at = coalesce(started_at, $4),
                    finished_at = $4
                where id = $1
                "#,
            )
            .bind(job_id)
            .bind(JobStatus::Succeeded.as_db_str())
            .bind(&result_json)
            .bind(now)
            .execute(pool)
            .await
            .map_err(db_err)?;
            self.job(job_id).await?.summary
        } else {
            let mut jobs = self.jobs.write().await;
            let job = jobs
                .get_mut(&job_id)
                .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))?;
            job.summary.status = JobStatus::Succeeded;
            job.summary.result_json = Some(result_json);
            job.summary.error_text = None;
            if job.summary.started_at.is_none() {
                job.summary.started_at = Some(now);
            }
            job.summary.finished_at = Some(now);
            job.summary.clone()
        };
        let _ = self.append_job_event(job_id, "info", message).await?;
        Ok(summary)
    }

    pub async fn mark_job_failed(
        &self,
        job_id: Uuid,
        error_text: impl Into<String>,
    ) -> Result<JobSummary, ApiError> {
        let now = Utc::now();
        let error_text = error_text.into();
        let summary = if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                update jobs
                set status = $2,
                    error_text = $3,
                    finished_at = $4,
                    started_at = coalesce(started_at, $4)
                where id = $1
                "#,
            )
            .bind(job_id)
            .bind(JobStatus::Failed.as_db_str())
            .bind(&error_text)
            .bind(now)
            .execute(pool)
            .await
            .map_err(db_err)?;
            self.job(job_id).await?.summary
        } else {
            let mut jobs = self.jobs.write().await;
            let job = jobs
                .get_mut(&job_id)
                .ok_or_else(|| ApiError::NotFound(format!("unknown job: {job_id}")))?;
            job.summary.status = JobStatus::Failed;
            job.summary.error_text = Some(error_text.clone());
            if job.summary.started_at.is_none() {
                job.summary.started_at = Some(now);
            }
            job.summary.finished_at = Some(now);
            job.summary.clone()
        };
        let _ = self.append_job_event(job_id, "error", error_text).await?;
        Ok(summary)
    }

    pub async fn create_conversation(
        &self,
        project_id: Uuid,
        title: String,
    ) -> Result<ConversationSummary, ApiError> {
        let now = Utc::now();
        let user = self.current_user();
        let conversation = ConversationSummary {
            id: Uuid::new_v4(),
            project_id,
            created_by: user.id,
            title,
            created_at: now,
            updated_at: now,
        };
        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into chat_conversations (id, project_id, created_by, title, created_at, updated_at)
                values ($1, $2, $3, $4, $5, $6)
                "#,
            )
            .bind(conversation.id)
            .bind(conversation.project_id)
            .bind(conversation.created_by)
            .bind(&conversation.title)
            .bind(conversation.created_at)
            .bind(conversation.updated_at)
            .execute(pool)
            .await
            .map_err(db_err)?;
            return Ok(conversation);
        }
        self.conversations
            .write()
            .await
            .insert(conversation.id, conversation.clone());
        self.messages
            .write()
            .await
            .entry(conversation.id)
            .or_insert_with(Vec::new);
        self.persist_local_metadata().await?;
        Ok(conversation)
    }

    pub async fn list_conversations(
        &self,
        project_id: Uuid,
    ) -> Result<Vec<ConversationSummary>, ApiError> {
        if let Some(pool) = &self.db_pool {
            let rows = sqlx::query(
                r#"
                select id, project_id, created_by, title, created_at, updated_at
                from chat_conversations
                where project_id = $1
                order by updated_at desc, created_at desc
                "#,
            )
            .bind(project_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut conversations = Vec::with_capacity(rows.len());
            for row in rows {
                conversations.push(ConversationSummary {
                    id: row.try_get("id").map_err(db_err)?,
                    project_id: row.try_get("project_id").map_err(db_err)?,
                    created_by: row.try_get("created_by").map_err(db_err)?,
                    title: row.try_get("title").map_err(db_err)?,
                    created_at: row.try_get("created_at").map_err(db_err)?,
                    updated_at: row.try_get("updated_at").map_err(db_err)?,
                });
            }
            return Ok(conversations);
        }
        let mut conversations = self
            .conversations
            .read()
            .await
            .values()
            .filter(|conversation| conversation.project_id == project_id)
            .cloned()
            .collect::<Vec<_>>();
        conversations.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| right.created_at.cmp(&left.created_at))
        });
        Ok(conversations)
    }

    pub async fn conversation(
        &self,
        project_id: Uuid,
        conversation_id: Uuid,
    ) -> Result<ConversationSummary, ApiError> {
        if let Some(pool) = &self.db_pool {
            let row = sqlx::query(
                r#"
                select id, project_id, created_by, title, created_at, updated_at
                from chat_conversations
                where id = $1 and project_id = $2
                "#,
            )
            .bind(conversation_id)
            .bind(project_id)
            .fetch_optional(pool)
            .await
            .map_err(db_err)?
            .ok_or_else(|| {
                ApiError::NotFound(format!(
                    "unknown conversation for project {project_id}: {conversation_id}"
                ))
            })?;
            return Ok(ConversationSummary {
                id: row.try_get("id").map_err(db_err)?,
                project_id: row.try_get("project_id").map_err(db_err)?,
                created_by: row.try_get("created_by").map_err(db_err)?,
                title: row.try_get("title").map_err(db_err)?,
                created_at: row.try_get("created_at").map_err(db_err)?,
                updated_at: row.try_get("updated_at").map_err(db_err)?,
            });
        }

        self.conversations
            .read()
            .await
            .get(&conversation_id)
            .filter(|conversation| conversation.project_id == project_id)
            .cloned()
            .ok_or_else(|| {
                ApiError::NotFound(format!(
                    "unknown conversation for project {project_id}: {conversation_id}"
                ))
            })
    }

    pub async fn list_messages(&self, conversation_id: Uuid) -> Result<Vec<ChatMessage>, ApiError> {
        if let Some(pool) = &self.db_pool {
            let rows = sqlx::query(
                r#"
                select id, conversation_id, role, content_text, created_by, created_at
                from chat_messages
                where conversation_id = $1
                order by created_at asc, id asc
                "#,
            )
            .bind(conversation_id)
            .fetch_all(pool)
            .await
            .map_err(db_err)?;
            let mut messages = Vec::with_capacity(rows.len());
            for row in rows {
                messages.push(ChatMessage {
                    id: row.try_get("id").map_err(db_err)?,
                    conversation_id: row.try_get("conversation_id").map_err(db_err)?,
                    role: row.try_get("role").map_err(db_err)?,
                    content_text: row.try_get("content_text").map_err(db_err)?,
                    created_by: row.try_get("created_by").map_err(db_err)?,
                    created_at: row.try_get("created_at").map_err(db_err)?,
                });
            }
            return Ok(messages);
        }
        self.messages
            .read()
            .await
            .get(&conversation_id)
            .cloned()
            .ok_or_else(|| ApiError::NotFound(format!("unknown conversation: {conversation_id}")))
    }

    pub async fn add_message(
        &self,
        conversation_id: Uuid,
        role: String,
        content_text: String,
    ) -> Result<ChatMessage, ApiError> {
        self.add_message_with_source(conversation_id, role, content_text, None)
            .await
    }

    pub async fn add_message_with_source(
        &self,
        conversation_id: Uuid,
        role: String,
        content_text: String,
        source_job_id: Option<Uuid>,
    ) -> Result<ChatMessage, ApiError> {
        let role = role.trim().to_string();
        let content_text = content_text.trim().to_string();
        if role.is_empty() {
            return Err(ApiError::BadRequest("message role is required".to_string()));
        }
        if content_text.is_empty() {
            return Err(ApiError::BadRequest(
                "message content is required".to_string(),
            ));
        }

        let now = Utc::now();
        let current_user = self.current_user();
        let created_by = if role == "assistant" || role == "system" {
            None
        } else {
            Some(current_user.id)
        };
        let message = ChatMessage {
            id: Uuid::new_v4(),
            conversation_id,
            role: role.clone(),
            content_text,
            created_by,
            created_at: now,
        };

        if let Some(pool) = &self.db_pool {
            sqlx::query(
                r#"
                insert into chat_messages (id, conversation_id, role, content_text, created_by, source_job_id, created_at)
                values ($1, $2, $3, $4, $5, $6, $7)
                "#,
            )
            .bind(message.id)
            .bind(message.conversation_id)
            .bind(&message.role)
            .bind(&message.content_text)
            .bind(message.created_by)
            .bind(source_job_id)
            .bind(message.created_at)
            .execute(pool)
            .await
            .map_err(db_err)?;
            sqlx::query(
                r#"
                update chat_conversations
                set updated_at = $2
                where id = $1
                "#,
            )
            .bind(conversation_id)
            .bind(now)
            .execute(pool)
            .await
            .map_err(db_err)?;
            return Ok(message);
        }

        let mut messages = self.messages.write().await;
        let bucket = messages.get_mut(&conversation_id).ok_or_else(|| {
            ApiError::NotFound(format!("unknown conversation: {conversation_id}"))
        })?;
        bucket.push(message.clone());
        let mut conversations = self.conversations.write().await;
        if let Some(conversation) = conversations.get_mut(&conversation_id) {
            conversation.updated_at = now;
        }
        drop(conversations);
        drop(messages);
        self.persist_local_metadata().await?;
        Ok(message)
    }

    async fn next_job_event_id(&self) -> u64 {
        let mut counter = self.job_event_counter.write().await;
        *counter += 1;
        *counter
    }

    async fn ensure_demo_user(&self) -> Result<(), ApiError> {
        let Some(pool) = &self.db_pool else {
            return Ok(());
        };
        let user = self.current_user();
        sqlx::query(
            r#"
            insert into users (id, email, name, auth_provider, created_at, updated_at)
            values ($1, $2, $3, $4, $5, $6)
            on conflict (id) do update
            set email = excluded.email,
                name = excluded.name,
                updated_at = excluded.updated_at
            "#,
        )
        .bind(user.id)
        .bind(&user.email)
        .bind(&user.name)
        .bind("demo")
        .bind(Utc::now())
        .bind(Utc::now())
        .execute(pool)
        .await
        .map_err(db_err)?;
        Ok(())
    }

    /// Returns the LLM config to use for chat requests.
    /// Priority: env vars (immutable) > web UI settings > desktop app state > none.
    pub async fn effective_llm(&self) -> Option<HostedLlmConfig> {
        if self.config.llm_from_env {
            return self.config.hosted_llm.clone();
        }
        let saved = self.settings_llm.read().await.clone();
        saved.or_else(|| self.config.hosted_llm.clone())
    }

    fn settings_llm_path(&self) -> std::path::PathBuf {
        self.config
            .metadata_path
            .parent()
            .unwrap_or(&self.config.metadata_path)
            .join("hosted-llm-config.json")
    }

    async fn load_settings_llm(&self) {
        let path = self.settings_llm_path();
        let raw = match tokio::fs::read_to_string(&path).await {
            Ok(raw) => raw,
            Err(_) => return,
        };
        match serde_json::from_str::<HostedLlmConfigFile>(&raw) {
            Ok(file) => match HostedLlmConfig::try_from(file) {
                Ok(cfg) => {
                    *self.settings_llm.write().await = Some(cfg);
                }
                Err(err) => {
                    tracing::warn!("ignoring invalid hosted-llm-config.json: {err}");
                }
            },
            Err(err) => {
                tracing::warn!("failed to parse hosted-llm-config.json: {err}");
            }
        }
    }

    pub async fn save_settings_llm(
        &self,
        cfg: Option<HostedLlmConfig>,
    ) -> Result<(), ApiError> {
        let path = self.settings_llm_path();
        match &cfg {
            None => {
                let _ = tokio::fs::remove_file(&path).await;
            }
            Some(c) => {
                let file = HostedLlmConfigFile::from(c);
                let payload = serde_json::to_vec_pretty(&file).map_err(|e| {
                    ApiError::Internal(format!("failed to serialize llm config: {e}"))
                })?;
                if let Some(parent) = path.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                tokio::fs::write(&path, payload).await?;
            }
        }
        *self.settings_llm.write().await = cfg;
        Ok(())
    }

    async fn load_local_metadata(&self) -> Result<(), ApiError> {
        if self.db_pool.is_some() {
            return Ok(());
        }

        let raw = match tokio::fs::read_to_string(&self.config.metadata_path).await {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(ApiError::Internal(format!(
                    "failed to read hosted metadata file {}: {err}",
                    self.config.metadata_path.display()
                )))
            }
        };

        let snapshot: LocalMetadataSnapshot = serde_json::from_str(&raw).map_err(|err| {
            ApiError::Internal(format!(
                "failed to parse hosted metadata file {}: {err}",
                self.config.metadata_path.display()
            ))
        })?;

        *self.projects.write().await = snapshot.projects;
        *self.file_revisions.write().await = snapshot.file_revisions;
        *self.jobs.write().await = snapshot.jobs;
        *self.conversations.write().await = snapshot.conversations;
        *self.messages.write().await = snapshot.messages;
        *self.job_event_counter.write().await = snapshot.job_event_counter;
        Ok(())
    }

    async fn persist_local_metadata(&self) -> Result<(), ApiError> {
        if self.db_pool.is_some() {
            return Ok(());
        }

        let snapshot = LocalMetadataSnapshot {
            projects: self.projects.read().await.clone(),
            file_revisions: self.file_revisions.read().await.clone(),
            jobs: self.jobs.read().await.clone(),
            conversations: self.conversations.read().await.clone(),
            messages: self.messages.read().await.clone(),
            job_event_counter: *self.job_event_counter.read().await,
        };

        if let Some(parent) = self.config.metadata_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let payload = serde_json::to_vec_pretty(&snapshot).map_err(|err| {
            ApiError::Internal(format!(
                "failed to serialize hosted metadata file {}: {err}",
                self.config.metadata_path.display()
            ))
        })?;
        tokio::fs::write(&self.config.metadata_path, payload).await?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct LocalMetadataSnapshot {
    projects: HashMap<Uuid, HostedProject>,
    file_revisions: HashMap<String, u64>,
    jobs: HashMap<Uuid, HostedJob>,
    conversations: HashMap<Uuid, ConversationSummary>,
    messages: HashMap<Uuid, Vec<ChatMessage>>,
    job_event_counter: u64,
}

async fn scaffold_workspace(path: &Path) -> Result<(), ApiError> {
    create_dir_all_with_context(path).await?;
    create_dir_all_with_context(&path.join("wiki")).await?;
    create_dir_all_with_context(&path.join("wiki").join("sources")).await?;
    create_dir_all_with_context(&path.join("raw").join("sources")).await?;
    create_dir_all_with_context(&path.join(".llm-wiki")).await?;
    write_if_missing(path.join("purpose.md"), "# Purpose\n").await?;
    write_if_missing(path.join("schema.md"), "# Schema\n").await?;
    write_if_missing(path.join("wiki").join("index.md"), "# Wiki Index\n").await?;
    write_if_missing(path.join("wiki").join("overview.md"), "# Wiki Overview\n").await?;
    write_if_missing(path.join("wiki").join("log.md"), "# Wiki Log\n").await?;
    Ok(())
}

async fn write_if_missing(path: PathBuf, contents: &str) -> Result<(), ApiError> {
    if let Some(parent) = path.parent() {
        create_dir_all_with_context(parent).await?;
    }
    if tokio::fs::metadata(&path).await.is_ok() {
        return Ok(());
    }
    tokio::fs::write(&path, contents).await.map_err(|err| {
        ApiError::Internal(format!(
            "failed to scaffold workspace file {}: {err}",
            path.display()
        ))
    })?;
    Ok(())
}

async fn create_dir_all_with_context(path: &Path) -> Result<(), ApiError> {
    tokio::fs::create_dir_all(path).await.map_err(|err| {
        ApiError::Internal(format!(
            "failed to create workspace directory {}: {err}",
            path.display()
        ))
    })
}

fn slugify(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_dash = false;
    for ch in input.chars() {
        let lowered = ch.to_ascii_lowercase();
        if lowered.is_ascii_alphanumeric() {
            out.push(lowered);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

pub type SharedState = Arc<AppState>;

fn project_summary_from_row(row: &sqlx::postgres::PgRow) -> Result<ProjectSummary, ApiError> {
    let status_raw: String = row.try_get("status").map_err(db_err)?;
    let status = ProjectStatus::from_db_str(&status_raw)
        .ok_or_else(|| ApiError::Internal(format!("invalid project status in db: {status_raw}")))?;
    Ok(ProjectSummary {
        id: row.try_get("id").map_err(db_err)?,
        name: row.try_get("name").map_err(db_err)?,
        slug: row.try_get("slug").map_err(db_err)?,
        workspace_path: row.try_get("workspace_path").map_err(db_err)?,
        owner_user_id: row.try_get("owner_user_id").map_err(db_err)?,
        status,
        created_at: row.try_get("created_at").map_err(db_err)?,
        updated_at: row.try_get("updated_at").map_err(db_err)?,
    })
}

fn job_summary_from_row(row: &sqlx::postgres::PgRow) -> Result<JobSummary, ApiError> {
    let job_type_raw: String = row.try_get("job_type").map_err(db_err)?;
    let status_raw: String = row.try_get("status").map_err(db_err)?;
    let job_type = JobType::from_db_str(&job_type_raw)
        .ok_or_else(|| ApiError::Internal(format!("invalid job type in db: {job_type_raw}")))?;
    let status = JobStatus::from_db_str(&status_raw)
        .ok_or_else(|| ApiError::Internal(format!("invalid job status in db: {status_raw}")))?;
    Ok(JobSummary {
        id: row.try_get("id").map_err(db_err)?,
        project_id: row.try_get("project_id").map_err(db_err)?,
        job_type,
        status,
        payload_json: row.try_get("payload_json").map_err(db_err)?,
        result_json: row.try_get("result_json").map_err(db_err)?,
        error_text: row.try_get("error_text").map_err(db_err)?,
        started_at: row.try_get("started_at").map_err(db_err)?,
        finished_at: row.try_get("finished_at").map_err(db_err)?,
        created_at: row.try_get("created_at").map_err(db_err)?,
    })
}

fn db_err(err: sqlx::Error) -> ApiError {
    ApiError::Internal(format!("database error: {err}"))
}

trait Pipe: Sized {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T {
        f(self)
    }
}

impl<T> Pipe for T {}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr},
        path::PathBuf,
    };

    use serde_json::json;
    use uuid::Uuid;

    use super::AppState;
    use crate::{config::Config, error::ApiError};

    fn test_config() -> Config {
        let workspace_root = PathBuf::from(format!("/tmp/llm-wiki-server-test-{}", Uuid::new_v4()));
        Config {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            workspace_root: workspace_root.clone(),
            database_url: None,
            metadata_path: workspace_root.join("hosted-metadata.json"),
            desktop_app_state_path: None,
            hosted_llm: None,
            web_search: None,
            demo_user_id: Uuid::new_v4(),
            demo_user_email: "demo@llm-wiki.local".to_string(),
            demo_user_name: "Demo User".to_string(),
        }
    }

    #[tokio::test]
    async fn in_memory_chat_persists_conversations_and_messages() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = AppState::new(config, None).await.expect("state");

        let project = state
            .create_project("Chat Persistence".to_string())
            .await
            .expect("project");
        let conversation = state
            .create_conversation(project.id, "Thread".to_string())
            .await
            .expect("conversation");

        let conversations = state
            .list_conversations(project.id)
            .await
            .expect("conversation list");
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0].id, conversation.id);

        let message = state
            .add_message(conversation.id, "user".to_string(), "hello".to_string())
            .await
            .expect("message");
        let messages = state
            .list_messages(conversation.id)
            .await
            .expect("message list");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, message.id);
        assert_eq!(messages[0].content_text, "hello");

        let updated = state
            .conversation(project.id, conversation.id)
            .await
            .expect("conversation lookup");
        assert!(updated.updated_at >= conversation.updated_at);

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn conversation_lookup_rejects_wrong_project() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = AppState::new(config, None).await.expect("state");

        let project_a = state
            .create_project("Alpha".to_string())
            .await
            .expect("project a");
        let project_b = state
            .create_project("Beta".to_string())
            .await
            .expect("project b");
        let conversation = state
            .create_conversation(project_a.id, "Thread".to_string())
            .await
            .expect("conversation");

        let err = state
            .conversation(project_b.id, conversation.id)
            .await
            .expect_err("conversation should be scoped to project");
        assert!(matches!(err, ApiError::NotFound(_)));

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn local_file_metadata_survives_restart() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = AppState::new(config.clone(), None).await.expect("state");

        let project = state
            .create_project("Persistent Project".to_string())
            .await
            .expect("project");
        let conversation = state
            .create_conversation(project.id, "Persistent Thread".to_string())
            .await
            .expect("conversation");
        state
            .add_message(
                conversation.id,
                "user".to_string(),
                "hello persisted world".to_string(),
            )
            .await
            .expect("message");

        drop(state);

        let reloaded = AppState::new(config, None).await.expect("reloaded state");
        let projects = reloaded.list_projects().await.expect("projects");
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, project.id);

        let conversations = reloaded
            .list_conversations(project.id)
            .await
            .expect("conversations");
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0].id, conversation.id);

        let messages = reloaded
            .list_messages(conversation.id)
            .await
            .expect("messages");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content_text, "hello persisted world");

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }

    #[tokio::test]
    async fn delete_project_cleans_workspace_and_local_metadata() {
        let config = test_config();
        let workspace_root = config.workspace_root.clone();
        let state = AppState::new(config.clone(), None).await.expect("state");

        let project = state
            .create_project("Delete Me".to_string())
            .await
            .expect("project");
        let conversation = state
            .create_conversation(project.id, "Delete Thread".to_string())
            .await
            .expect("conversation");
        state
            .add_message(conversation.id, "user".to_string(), "bye".to_string())
            .await
            .expect("message");
        state.next_revision(project.id, "wiki/delete-me.md").await;
        state
            .create_job(project.id, crate::models::JobType::Ingest, json!({ "paths": [] }))
            .await
            .expect("job");

        let workspace_dir = workspace_root.join(project.id.to_string());
        assert!(tokio::fs::metadata(&workspace_dir).await.is_ok());

        state.delete_project(project.id).await.expect("delete project");

        let projects = state.list_projects().await.expect("projects");
        assert!(projects.is_empty());
        assert!(matches!(state.project(project.id).await, Err(ApiError::NotFound(_))));
        assert!(state.list_jobs(project.id).await.expect("jobs").is_empty());
        assert!(
            matches!(
                state.list_messages(conversation.id).await,
                Err(ApiError::NotFound(_))
            )
        );
        assert!(tokio::fs::metadata(&workspace_dir).await.is_err());

        drop(state);

        let reloaded = AppState::new(config, None).await.expect("reloaded state");
        assert!(reloaded.list_projects().await.expect("projects").is_empty());

        let _ = tokio::fs::remove_dir_all(workspace_root).await;
    }
}
