use axum::{extract::State, Json};

use crate::{app_state::SharedState, models::HealthResponse};

pub async fn health(State(state): State<SharedState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        service: "llm-wiki-hosted-api",
        version: env!("CARGO_PKG_VERSION"),
        workspace_root: state.config.workspace_root.display().to_string(),
        demo_auth: true,
        database_enabled: state.db_pool.is_some(),
        metadata_backend: state.metadata_backend().to_string(),
        llm_enabled: state.config.hosted_llm.is_some(),
        web_search_enabled: state.config.web_search.is_some(),
    })
}
