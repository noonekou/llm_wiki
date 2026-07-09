pub mod app_state;
pub mod config;
pub mod db;
pub mod error;
pub mod ingest;
pub mod llm;
pub mod models;
pub mod routes;
pub mod web_search;

use std::net::SocketAddr;
use std::sync::Arc;

use app_state::AppState;
use config::Config;
use db::init_pool;
use routes::router;
use tokio::net::TcpListener;
use tracing::info;

pub async fn run(config: Config) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    init_tracing();

    tokio::fs::create_dir_all(&config.workspace_root).await?;
    let pool = init_pool(&config).await?;

    let addr = SocketAddr::new(config.host, config.port);
    let listener = TcpListener::bind(addr).await?;
    let state = Arc::new(AppState::new(config, pool).await?);
    let app = router(state);

    info!("hosted API listening on http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;

    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("llm_wiki_server=debug,tower_http=info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}
