//! Transactional outbox publisher and independent idempotent projection consumer.
use std::time::Duration;

use chrono::Utc;
use futures_util::StreamExt;
use lapin::{
    BasicProperties, Channel, Connection, ConnectionProperties,
    options::{
        BasicAckOptions, BasicConsumeOptions, BasicNackOptions, BasicPublishOptions,
        BasicQosOptions, ConfirmSelectOptions, ExchangeDeclareOptions, QueueBindOptions,
        QueueDeclareOptions,
    },
    types::{AMQPValue, FieldTable},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{models::MessageDto, state::AppState};

const EXCHANGE: &str = "coco.events";
const QUEUE: &str = "coco.message.events";
const ROUTING_KEY: &str = "message.created";

#[derive(FromRow)]
struct OutboxRow {
    id: Uuid,
    event_type: String,
    payload: Value,
    attempts: i32,
}

#[derive(Debug, Deserialize)]
struct Envelope {
    event_id: Uuid,
    event_type: String,
    payload: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectOutcome {
    Applied,
    Duplicate,
}

#[derive(Debug)]
pub enum ProjectError {
    /// Malformed or contradictory event: never redeliver forever.
    Permanent(String),
    /// Database failure: requeue for retry.
    Transient(String),
}

async fn topology(channel: &Channel) -> Result<(), lapin::Error> {
    channel
        .exchange_declare(
            EXCHANGE,
            lapin::ExchangeKind::Direct,
            ExchangeDeclareOptions {
                durable: true,
                ..Default::default()
            },
            FieldTable::default(),
        )
        .await?;
    let mut args = FieldTable::default();
    args.insert(
        "x-queue-type".into(),
        AMQPValue::LongString("quorum".into()),
    );
    channel
        .queue_declare(
            QUEUE,
            QueueDeclareOptions {
                durable: true,
                ..Default::default()
            },
            args,
        )
        .await?;
    channel
        .queue_bind(
            QUEUE,
            EXCHANGE,
            ROUTING_KEY,
            QueueBindOptions::default(),
            FieldTable::default(),
        )
        .await?;
    Ok(())
}

pub async fn publisher_loop(state: AppState) {
    loop {
        match publisher_session(&state).await {
            Ok(()) => tracing::warn!("outbox publisher channel closed; reconnecting"),
            Err(err) => {
                tracing::warn!(error = %truncate(&err), "outbox publisher unavailable; retrying")
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn publisher_session(state: &AppState) -> Result<(), String> {
    let connection =
        Connection::connect(&state.config.rabbitmq_url, ConnectionProperties::default())
            .await
            .map_err(|e| e.to_string())?;
    let channel = connection
        .create_channel()
        .await
        .map_err(|e| e.to_string())?;
    topology(&channel).await.map_err(|e| e.to_string())?;
    channel
        .confirm_select(ConfirmSelectOptions::default())
        .await
        .map_err(|e| e.to_string())?;
    loop {
        let count = publish_batch(state, &channel).await?;
        if count == 0 {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(200)) => {},
                _ = state.outbox_notify.notified() => {},
            }
        } else {
            state.outbox_notify.notify_one();
        }
    }
}

fn truncate(raw: &str) -> String {
    raw.chars().take(400).collect()
}

async fn publish_batch(state: &AppState, channel: &Channel) -> Result<usize, String> {
    let rows: Vec<OutboxRow> = sqlx::query_as(
        "SELECT id,event_type,payload,attempts FROM outbox_events \
         WHERE status='pending' AND available_at<=now() ORDER BY created_at,id LIMIT 50",
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| e.to_string())?;
    let count = rows.len();
    for row in rows {
        let body = json!({
            "event_id": row.id, "event_type": row.event_type,
            "occurred_at": Utc::now(), "payload": row.payload
        });
        let encoded = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
        let properties = BasicProperties::default()
            .with_delivery_mode(2)
            .with_content_type("application/json".into())
            .with_message_id(row.id.to_string().into());
        let publish = channel
            .basic_publish(
                EXCHANGE,
                ROUTING_KEY,
                BasicPublishOptions::default(),
                &encoded,
                properties,
            )
            .await
            .map_err(|e| e.to_string())?;
        let result = tokio::time::timeout(Duration::from_secs(5), publish).await;
        let error = match result {
            Ok(Ok(lapin::publisher_confirm::Confirmation::Ack(_))) => {
                sqlx::query(
                    "UPDATE outbox_events SET status='published',published_at=now(),attempts=attempts+1,last_error=NULL \
                     WHERE id=$1 AND status='pending'",
                )
                .bind(row.id)
                .execute(&state.db)
                .await
                .map_err(|e| e.to_string())?;
                continue;
            }
            Ok(Ok(lapin::publisher_confirm::Confirmation::Nack(_))) => "broker_nack".to_owned(),
            Ok(Ok(_)) => "unexpected_confirm".to_owned(),
            Ok(Err(e)) => format!("publish_error: {e}"),
            Err(_) => "publisher_confirm_timeout".to_owned(),
        };
        tracing::warn!(event_id=%row.id, category=%truncate(&error), "outbox publish failed; will retry");
        let delay = 1_i64 << (row.attempts.saturating_add(1).min(6));
        let _ = sqlx::query(
            "UPDATE outbox_events SET attempts=attempts+1, \
             available_at=now()+($2 * interval '1 second'), last_error=$3 WHERE id=$1 AND status='pending'",
        )
        .bind(row.id)
        .bind(delay)
        .bind(truncate(&error))
        .execute(&state.db)
        .await;
        // A timed-out/nacked connection is recreated. The row may already have reached
        // the broker; consumers deduplicate by event/message id.
        if error != "broker_nack" {
            return Err(error);
        }
    }
    Ok(count)
}

pub async fn consumer_loop(state: AppState) {
    loop {
        match consumer_session(&state).await {
            Ok(()) => tracing::warn!("outbox consumer stream ended; reconnecting"),
            Err(err) => {
                tracing::warn!(error = %truncate(&err), "outbox consumer unavailable; retrying")
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

async fn consumer_session(state: &AppState) -> Result<(), String> {
    let connection =
        Connection::connect(&state.config.rabbitmq_url, ConnectionProperties::default())
            .await
            .map_err(|e| e.to_string())?;
    let channel = connection
        .create_channel()
        .await
        .map_err(|e| e.to_string())?;
    topology(&channel).await.map_err(|e| e.to_string())?;
    channel
        .basic_qos(20, BasicQosOptions::default())
        .await
        .map_err(|e| e.to_string())?;
    let mut consumer = channel
        .basic_consume(
            QUEUE,
            "coco-projector",
            BasicConsumeOptions::default(),
            FieldTable::default(),
        )
        .await
        .map_err(|e| e.to_string())?;
    while let Some(delivery) = consumer.next().await {
        let delivery = delivery.map_err(|e| e.to_string())?;
        match project_delivery(&state.db, &delivery.data).await {
            Ok(outcome) => {
                delivery
                    .ack(BasicAckOptions::default())
                    .await
                    .map_err(|e| e.to_string())?;
                tracing::debug!(?outcome, "message event projected");
            }
            Err(ProjectError::Permanent(reason)) => {
                tracing::error!(reason=%truncate(&reason), "invalid message event rejected");
                delivery
                    .nack(BasicNackOptions {
                        requeue: false,
                        ..Default::default()
                    })
                    .await
                    .map_err(|e| e.to_string())?;
            }
            Err(ProjectError::Transient(reason)) => {
                tracing::warn!(error=%truncate(&reason), "projection transient failure; requeue");
                delivery
                    .nack(BasicNackOptions {
                        requeue: true,
                        ..Default::default()
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
    }
    Ok(())
}

/// Idempotent consumer transaction: processed_events and message_projections commit together,
/// and only then is the broker delivery acknowledged.
pub async fn project_delivery(pool: &PgPool, raw: &[u8]) -> Result<ProjectOutcome, ProjectError> {
    let envelope: Envelope = serde_json::from_slice(raw)
        .map_err(|e| ProjectError::Permanent(format!("invalid envelope: {e}")))?;
    if envelope.event_type != ROUTING_KEY {
        return Err(ProjectError::Permanent("unsupported event_type".into()));
    }
    let message: MessageDto = serde_json::from_value(
        envelope
            .payload
            .get("message")
            .cloned()
            .unwrap_or(Value::Null),
    )
    .map_err(|e| ProjectError::Permanent(format!("invalid message payload: {e}")))?;
    if message.id != envelope.event_id || message.kind != "text" {
        return Err(ProjectError::Permanent(
            "event/message identity contradiction".into(),
        ));
    }
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| ProjectError::Transient(e.to_string()))?;
    let inserted: Result<Option<Uuid>, sqlx::Error> = sqlx::query_scalar(
        "INSERT INTO processed_events (event_id,message_id,event_type) VALUES ($1,$2,$3) \
         ON CONFLICT (message_id) DO NOTHING RETURNING event_id",
    )
    .bind(envelope.event_id)
    .bind(message.id)
    .bind(&envelope.event_type)
    .fetch_optional(&mut *tx)
    .await;
    let inserted = match inserted {
        Ok(value) => value,
        Err(err) if matches!(&err, sqlx::Error::Database(e) if e.is_unique_violation()) => {
            return Err(ProjectError::Permanent(
                "event id conflicts with another message".into(),
            ));
        }
        Err(err) => return Err(ProjectError::Transient(err.to_string())),
    };
    let outcome = if inserted.is_some() {
        sqlx::query(
            "INSERT INTO message_projections (message_id,conversation_id,seq,sender_id,created_at,processed_at) \
             VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT DO NOTHING",
        )
        .bind(message.id)
        .bind(message.conversation_id)
        .bind(message.seq)
        .bind(message.sender_id)
        .bind(message.created_at)
        .execute(&mut *tx)
        .await
        .map_err(|e| ProjectError::Transient(e.to_string()))?;
        ProjectOutcome::Applied
    } else {
        ProjectOutcome::Duplicate
    };
    tx.commit()
        .await
        .map_err(|e| ProjectError::Transient(e.to_string()))?;
    Ok(outcome)
}
