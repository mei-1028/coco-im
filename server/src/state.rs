use std::sync::Arc;

use redis::aio::ConnectionManager;
use sqlx::PgPool;
use thiserror::Error;

use crate::{
    config::AppConfig,
    db::{DbInitError, init_postgres, init_redis},
};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: PgPool,
    pub redis: ConnectionManager,
}

#[derive(Debug, Error)]
pub enum StartupError {
    #[error("database initialization failed: {0}")]
    Db(#[from] DbInitError),
}

impl AppState {
    pub async fn connect(config: AppConfig) -> Result<Self, StartupError> {
        let db = init_postgres(&config.database_url).await?;
        let redis = init_redis(&config.redis_url).await?;
        Ok(Self {
            config: Arc::new(config),
            db,
            redis,
        })
    }
}
