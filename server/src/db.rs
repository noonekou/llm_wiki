use std::path::Path;

use sqlx::{migrate::Migrator, postgres::PgPoolOptions, PgPool};
use tracing::{info, warn};

use crate::config::Config;

pub async fn init_pool(
    config: &Config,
) -> Result<Option<PgPool>, Box<dyn std::error::Error + Send + Sync>> {
    let Some(database_url) = config.database_url.as_deref() else {
        warn!("LLM_WIKI_SERVER_DATABASE_URL not set; running with in-memory metadata");
        return Ok(None);
    };

    let pool = PgPoolOptions::new()
        .max_connections(10)
        .connect(database_url)
        .await?;
    let migrator = Migrator::new(Path::new("./server/migrations")).await?;
    migrator.run(&pool).await?;
    info!("postgres connected and migrations applied");
    Ok(Some(pool))
}
