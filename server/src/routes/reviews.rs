use axum::{
    extract::{Path, State},
    Json,
};
use uuid::Uuid;

use crate::{app_state::SharedState, error::ApiError, models::NotImplementedResponse};

pub async fn list_reviews(
    State(state): State<SharedState>,
    Path(project_id): Path<Uuid>,
) -> Result<Json<NotImplementedResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(NotImplementedResponse {
        ok: false,
        code: "not_implemented",
        message: "Hosted review persistence is not implemented in the skeleton server yet.",
    }))
}

pub async fn resolve_review(
    State(state): State<SharedState>,
    Path((project_id, _review_id)): Path<(Uuid, String)>,
) -> Result<Json<NotImplementedResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(NotImplementedResponse {
        ok: false,
        code: "not_implemented",
        message: "Hosted review resolution is not implemented in the skeleton server yet.",
    }))
}

pub async fn dismiss_review(
    State(state): State<SharedState>,
    Path((project_id, _review_id)): Path<(Uuid, String)>,
) -> Result<Json<NotImplementedResponse>, ApiError> {
    let _ = state.project(project_id).await?;
    Ok(Json(NotImplementedResponse {
        ok: false,
        code: "not_implemented",
        message: "Hosted review dismissal is not implemented in the skeleton server yet.",
    }))
}
