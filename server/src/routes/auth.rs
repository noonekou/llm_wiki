use axum::{extract::State, Json};

use crate::{
    app_state::SharedState,
    error::ApiError,
    models::{AckResponse, LoginRequest, LoginResponse},
};

pub async fn login(
    State(state): State<SharedState>,
    Json(payload): Json<LoginRequest>,
) -> Result<Json<LoginResponse>, ApiError> {
    if payload.email.trim().is_empty() {
        return Err(ApiError::BadRequest("email is required".to_string()));
    }
    if payload.password.trim().is_empty() {
        return Err(ApiError::BadRequest("password is required".to_string()));
    }
    Ok(Json(LoginResponse {
        ok: true,
        user: state.current_user(),
    }))
}

pub async fn logout() -> Json<AckResponse> {
    Json(AckResponse { ok: true })
}

pub async fn me(State(state): State<SharedState>) -> Json<LoginResponse> {
    Json(LoginResponse {
        ok: true,
        user: state.current_user(),
    })
}
