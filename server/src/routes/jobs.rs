use axum::{
    extract::{Path, State},
    response::IntoResponse,
    Json,
};
use serde_json::json;
use uuid::Uuid;

use crate::{
    app_state::SharedState,
    error::ApiError,
    ingest::{self, HostedJobMode},
    models::JobType,
    models::{
        IngestJobRequest, JobEventsResponse, JobResponse, JobsResponse, NotImplementedResponse,
    },
};

pub async fn list_jobs(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<JobsResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(JobsResponse {
        ok: true,
        jobs: state.list_jobs(project_id).await?,
    }))
}

pub async fn create_ingest_job(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
    Json(payload): Json<IngestJobRequest>,
) -> Result<Json<JobResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let job = state
        .create_job(
            project_id,
            JobType::Ingest,
            json!({ "paths": payload.paths }),
        )
        .await?;
    ingest::spawn_job(
        state.clone(),
        project,
        job.summary.id,
        HostedJobMode::Ingest {
            paths: payload.paths,
        },
    );
    Ok(Json(JobResponse {
        ok: true,
        job: job.summary,
    }))
}

pub async fn create_rescan_job(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<JobResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let job = state
        .create_job(project_id, JobType::Rescan, json!({}))
        .await?;
    ingest::spawn_job(
        state.clone(),
        project,
        job.summary.id,
        HostedJobMode::Rescan,
    );
    Ok(Json(JobResponse {
        ok: true,
        job: job.summary,
    }))
}

pub async fn create_reindex_job(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<JobResponse>, ApiError> {
    let project = state.project(project_id).await?;
    let job = state
        .create_job(project_id, JobType::Reindex, json!({}))
        .await?;
    ingest::spawn_job(
        state.clone(),
        project,
        job.summary.id,
        HostedJobMode::Reindex,
    );
    Ok(Json(JobResponse {
        ok: true,
        job: job.summary,
    }))
}

pub async fn get_job(
    State(state): State<SharedState>,
    Path((project_id, job_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<JobResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    let job = state.job_for_project(project_id, job_id).await?;
    Ok(Json(JobResponse {
        ok: true,
        job: job.summary,
    }))
}

pub async fn list_job_events(
    State(state): State<SharedState>,
    Path((project_id, job_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<JobEventsResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    let job = state.job_for_project(project_id, job_id).await?;
    Ok(Json(JobEventsResponse {
        ok: true,
        events: job.events,
    }))
}

pub async fn stream_project_events(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<impl IntoResponse, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(NotImplementedResponse {
        ok: false,
        code: "not_implemented",
        message: "SSE event streaming is not implemented in the skeleton server yet.",
    }))
}
