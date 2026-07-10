use std::sync::Arc;

use axum::{
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};

use crate::app_state::AppState;

pub mod auth;
pub mod chat;
pub mod files;
pub mod health;
pub mod jobs;
pub mod projects;
pub mod reviews;
pub mod search;
pub mod settings;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/v1/health", get(health::health))
        .route("/api/v1/auth/login", post(auth::login))
        .route("/api/v1/auth/logout", post(auth::logout))
        .route("/api/v1/me", get(auth::me))
        .route(
            "/api/v1/projects",
            get(projects::list_projects).post(projects::create_project),
        )
        .route(
            "/api/v1/projects/:project_id",
            get(projects::get_project).delete(projects::delete_project),
        )
        .route(
            "/api/v1/projects/:project_id/members",
            get(projects::list_members).post(projects::add_member),
        )
        .route(
            "/api/v1/projects/:project_id/members/:user_id",
            patch(projects::update_member).delete(projects::delete_member),
        )
        .route("/api/v1/projects/:project_id/files", get(files::list_files))
        .route(
            "/api/v1/projects/:project_id/files/content",
            get(files::get_file_content)
                .put(files::put_file_content)
                .delete(files::delete_file_content),
        )
        .route(
            "/api/v1/projects/:project_id/uploads",
            post(files::upload_files),
        )
        .route(
            "/api/v1/projects/:project_id/search",
            post(search::search_project),
        )
        .route("/api/v1/projects/:project_id/graph", get(search::graph))
        .route(
            "/api/v1/projects/:project_id/reviews",
            get(reviews::list_reviews),
        )
        .route(
            "/api/v1/projects/:project_id/reviews/:review_id/resolve",
            post(reviews::resolve_review),
        )
        .route(
            "/api/v1/projects/:project_id/reviews/:review_id/dismiss",
            post(reviews::dismiss_review),
        )
        .route(
            "/api/v1/projects/:project_id/conversations",
            get(chat::list_conversations).post(chat::create_conversation),
        )
        .route(
            "/api/v1/projects/:project_id/conversations/:conversation_id/messages",
            get(chat::list_messages).post(chat::create_message),
        )
        .route("/api/v1/projects/:project_id/chat", post(chat::chat))
        .route("/api/v1/projects/:project_id/jobs", get(jobs::list_jobs))
        .route(
            "/api/v1/projects/:project_id/jobs/ingest",
            post(jobs::create_ingest_job),
        )
        .route(
            "/api/v1/projects/:project_id/jobs/rescan",
            post(jobs::create_rescan_job),
        )
        .route(
            "/api/v1/projects/:project_id/jobs/reindex",
            post(jobs::create_reindex_job),
        )
        .route(
            "/api/v1/projects/:project_id/jobs/:job_id",
            get(jobs::get_job),
        )
        .route(
            "/api/v1/projects/:project_id/jobs/:job_id/events",
            get(jobs::list_job_events),
        )
        .route(
            "/api/v1/projects/:project_id/events/stream",
            get(jobs::stream_project_events),
        )
        .route(
            "/api/v1/settings/llm",
            get(settings::get_llm)
                .put(settings::put_llm)
                .delete(settings::delete_llm),
        )
        .route("/api/v1/settings/llm/test", post(settings::test_llm))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
