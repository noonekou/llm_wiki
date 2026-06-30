use axum::{
    extract::{Path, State},
    Json,
};
use uuid::Uuid;

use crate::{
    app_state::SharedState,
    error::ApiError,
    models::{
        AddMemberRequest, CreateProjectRequest, DeleteProjectResponse, ProjectMembersResponse,
        ProjectResponse, ProjectsResponse, UpdateMemberRequest,
    },
};

pub async fn list_projects(
    State(state): State<SharedState>,
) -> Result<Json<ProjectsResponse>, ApiError> {
    Ok(Json(ProjectsResponse {
        ok: true,
        projects: state.list_projects().await?,
    }))
}

pub async fn create_project(
    State(state): State<SharedState>,
    Json(payload): Json<CreateProjectRequest>,
) -> Result<Json<ProjectResponse>, ApiError> {
    let project = state.create_project(payload.name).await?;
    Ok(Json(ProjectResponse { ok: true, project }))
}

pub async fn get_project(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<ProjectResponse>, ApiError> {
    let project = state.project(project_id).await?;
    Ok(Json(ProjectResponse {
        ok: true,
        project: project.summary,
    }))
}

pub async fn delete_project(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<DeleteProjectResponse>, ApiError> {
    state.delete_project(project_id).await?;
    Ok(Json(DeleteProjectResponse {
        ok: true,
        deleted_project_id: project_id,
    }))
}

pub async fn list_members(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<ProjectMembersResponse>, ApiError> {
    Ok(Json(ProjectMembersResponse {
        ok: true,
        members: state.list_members(project_id).await?,
    }))
}

pub async fn add_member(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
    Json(payload): Json<AddMemberRequest>,
) -> Result<Json<ProjectMembersResponse>, ApiError> {
    let members = state
        .add_or_update_member(project_id, payload.user_id, payload.role)
        .await?;
    Ok(Json(ProjectMembersResponse { ok: true, members }))
}

pub async fn update_member(
    State(state): State<SharedState>,
    Path((project_id, user_id)): Path<(Uuid, Uuid)>,
    Json(payload): Json<UpdateMemberRequest>,
) -> Result<Json<ProjectMembersResponse>, ApiError> {
    let members = state
        .add_or_update_member(project_id, user_id, payload.role)
        .await?;
    Ok(Json(ProjectMembersResponse { ok: true, members }))
}

pub async fn delete_member(
    State(state): State<SharedState>,
    Path((project_id, user_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<ProjectMembersResponse>, ApiError> {
    let members = state.delete_member(project_id, user_id).await?;
    Ok(Json(ProjectMembersResponse { ok: true, members }))
}
