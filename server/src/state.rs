use std::sync::Arc;

use redis::aio::ConnectionManager;
use sqlx::PgPool;
use thiserror::Error;
use tokio::sync::{Notify, broadcast};

use crate::{
    config::AppConfig,
    db::{DbInitError, init_postgres, init_redis},
    hub::HubEvent,
};

pub struct AppState {
    pub config: Arc<AppConfig>,
    pub db: PgPool,
    pub redis: ConnectionManager,
    pub hub: broadcast::Sender<HubEvent>,
    pub outbox_notify: Arc<Notify>,
}

impl Clone for AppState {
    fn clone(&self) -> Self {
        Self {
            config: self.config.clone(),
            db: self.db.clone(),
            redis: self.redis.clone(),
            hub: self.hub.clone(),
            outbox_notify: self.outbox_notify.clone(),
        }
    }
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
        let (hub, _) = broadcast::channel(2048);
        Ok(Self {
            config: Arc::new(config),
            db,
            redis,
            hub,
            outbox_notify: Arc::new(Notify::new()),
        })
    }

    /// Start the durable outbox publisher and independent idempotent projector.
    pub fn spawn_workers(&self) -> Vec<tokio::task::JoinHandle<()>> {
        vec![
            tokio::spawn(crate::outbox::publisher_loop(self.clone())),
            tokio::spawn(crate::outbox::consumer_loop(self.clone())),
        ]
    }
}
