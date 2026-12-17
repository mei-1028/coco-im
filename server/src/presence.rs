use chrono::Utc;
use redis::{AsyncCommands, aio::ConnectionManager};
use uuid::Uuid;

const LEASE_SECS: i64 = 75;

fn key(user_id: Uuid) -> String {
    format!("coco:presence:{user_id}")
}

/// Best-effort Redis lease refresh. Real-time delivery must continue if presence degrades.
pub async fn touch(redis: &ConnectionManager, user_id: Uuid, conn_id: Uuid) {
    let mut conn = redis.clone();
    let score = Utc::now().timestamp_millis();
    let result: Result<(), redis::RedisError> = async {
        let _: i64 = conn
            .zadd(key(user_id), conn_id.to_string(), score as f64)
            .await?;
        let _: bool = conn.expire(key(user_id), LEASE_SECS).await?;
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::warn!(user_id = %user_id, error = %err, "presence refresh degraded");
    }
}

pub async fn remove(redis: &ConnectionManager, user_id: Uuid, conn_id: Uuid) {
    let mut conn = redis.clone();
    let result: Result<(), redis::RedisError> = async {
        let _: i64 = conn.zrem(key(user_id), conn_id.to_string()).await?;
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::warn!(user_id = %user_id, error = %err, "presence removal degraded");
    }
}

pub async fn is_online(redis: &ConnectionManager, user_id: Uuid) -> bool {
    let mut conn = redis.clone();
    let now = Utc::now().timestamp_millis();
    // A user has only a handful of live connections; reading their leases and comparing
    // locally avoids protocol-specific score-bound formatting for epoch milliseconds.
    let result: Result<Vec<(String, f64)>, redis::RedisError> =
        conn.zrange_withscores(key(user_id), 0, -1).await;
    let oldest_live_lease = (now - LEASE_SECS * 1000) as f64;
    match result {
        Ok(members) => members.iter().any(|(_, score)| *score >= oldest_live_lease),
        Err(err) => {
            tracing::warn!(user_id = %user_id, error = %err, "presence query degraded to offline");
            false
        }
    }
}
