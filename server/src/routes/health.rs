use std::time::Duration;

use axum::{Json, extract::State, http::StatusCode};
use lapin::{Connection, ConnectionProperties};
use serde::Serialize;

use crate::state::AppState;

#[derive(Serialize)]
pub struct LiveResponse {
    pub status: &'static str,
}

pub async fn live() -> Json<LiveResponse> {
    Json(LiveResponse { status: "ok" })
}

#[derive(Serialize)]
pub struct Checks {
    pub postgres: &'static str,
    pub redis: &'static str,
    pub rabbitmq: &'static str,
}

#[derive(Serialize)]
pub struct ReadyResponse {
    pub status: &'static str,
    pub checks: Checks,
    #[serde(rename = "async", skip_serializing_if = "Option::is_none")]
    pub async_stats: Option<AsyncStats>,
}

#[derive(Serialize)]
pub struct AsyncStats {
    pub outbox_pending: i64,
    pub outbox_published: i64,
    pub processed: i64,
}

async fn async_stats(state: &AppState) -> Option<AsyncStats> {
    let future = async {
        sqlx::query_as::<_, (i64, i64, i64)>(
            "SELECT \
             (SELECT COUNT(*) FROM outbox_events WHERE status='pending'), \
             (SELECT COUNT(*) FROM outbox_events WHERE status='published'), \
             (SELECT COUNT(*) FROM processed_events)",
        )
        .fetch_one(&state.db)
        .await
    };
    match tokio::time::timeout(Duration::from_secs(2), future).await {
        Ok(Ok((outbox_pending, outbox_published, processed))) => Some(AsyncStats {
            outbox_pending,
            outbox_published,
            processed,
        }),
        _ => None,
    }
}

async fn check_postgres(state: &AppState) -> bool {
    let future = async {
        sqlx::query_scalar::<_, i32>("SELECT 1")
            .fetch_one(&state.db)
            .await
    };
    matches!(
        tokio::time::timeout(Duration::from_secs(2), future).await,
        Ok(Ok(1))
    )
}

async fn check_redis(state: &AppState) -> bool {
    let mut connection = state.redis.clone();
    let future = async move {
        let pong: String = redis::cmd("PING").query_async(&mut connection).await?;
        Ok::<String, redis::RedisError>(pong)
    };
    matches!(
        tokio::time::timeout(Duration::from_secs(2), future).await,
        Ok(Ok(pong)) if pong == "PONG"
    )
}

async fn check_rabbitmq(state: &AppState) -> bool {
    let url = state.config.rabbitmq_url.clone();
    let future = async move {
        let connection = Connection::connect(&url, ConnectionProperties::default()).await?;
        let _channel = connection.create_channel().await?;
        Ok::<(), lapin::Error>(())
    };
    match tokio::time::timeout(Duration::from_secs(2), future).await {
        Ok(Ok(())) => true,
        Ok(Err(_)) => {
            tracing::warn!(dependency = "rabbitmq", "readiness probe failed");
            false
        }
        Err(_) => {
            tracing::warn!(dependency = "rabbitmq", "readiness probe timed out");
            false
        }
    }
}

pub async fn ready(State(state): State<AppState>) -> (StatusCode, Json<ReadyResponse>) {
    let (pg_up, redis_up, rabbit_up) = tokio::join!(
        check_postgres(&state),
        check_redis(&state),
        check_rabbitmq(&state)
    );
    let ready = pg_up && redis_up && rabbit_up;
    let async_stats = if pg_up {
        async_stats(&state).await
    } else {
        None
    };
    let response = ReadyResponse {
        status: if ready { "ready" } else { "degraded" },
        checks: Checks {
            postgres: if pg_up { "up" } else { "down" },
            redis: if redis_up { "up" } else { "down" },
            rabbitmq: if rabbit_up { "up" } else { "down" },
        },
        async_stats,
    };
    (
        if ready {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(response),
    )
}
