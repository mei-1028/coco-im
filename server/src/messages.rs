use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    error::AppError,
    hub::HubEvent,
    models::{MESSAGE_SELECT, MessageDto, MessageRow, UserSummary, validate_content},
    state::AppState,
};

#[derive(Debug)]
pub struct SendInput {
    pub conversation_id: Uuid,
    pub client_msg_id: Uuid,
    pub content: String,
}

#[derive(FromRow)]
struct ConversationLock {
    #[allow(dead_code)]
    id: Uuid,
    kind: String,
    direct_user_a: Option<Uuid>,
    direct_user_b: Option<Uuid>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ReadResult {
    pub conversation_id: Uuid,
    pub read_seq: i64,
    pub unread_count: i64,
}

/// Shared WS/REST send path. Locks the sender first, then the conversation, so replay
/// of a committed client id is idempotent even after the sender loses access.
pub async fn send_message(
    state: &AppState,
    sender_id: Uuid,
    input: SendInput,
    origin_ws: Option<Uuid>,
) -> Result<(MessageDto, bool), AppError> {
    validate_content(&input.content)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let sender: Option<UserSummary> =
        sqlx::query_as("SELECT id, username, display_name FROM users WHERE id = $1 FOR UPDATE")
            .bind(sender_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(AppError::internal)?;
    let sender = sender.ok_or_else(AppError::unauthorized)?;

    let existing: Option<MessageRow> = sqlx::query_as(&format!(
        "{MESSAGE_SELECT} WHERE m.sender_id = $1 AND m.client_msg_id = $2"
    ))
    .bind(sender_id)
    .bind(input.client_msg_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    if let Some(row) = existing {
        tx.commit().await.map_err(AppError::internal)?;
        return Ok((row.into_dto(), true));
    }

    let conv: Option<ConversationLock> = sqlx::query_as(
        "SELECT id, kind, direct_user_a, direct_user_b FROM conversations WHERE id = $1 FOR UPDATE",
    )
    .bind(input.conversation_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let conv = conv
        .ok_or_else(|| AppError::not_found("CONVERSATION_NOT_FOUND", "会话不存在或当前不可访问"))?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM conversation_members \
         WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL)",
    )
    .bind(conv.id)
    .bind(sender_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    if !active {
        return Err(AppError::not_found(
            "CONVERSATION_NOT_FOUND",
            "会话不存在或当前不可访问",
        ));
    }
    if conv.kind == "direct" {
        let (Some(a), Some(b)) = (conv.direct_user_a, conv.direct_user_b) else {
            return Err(AppError::internal(
                "direct conversation missing participants",
            ));
        };
        let (low, high) = if a < b { (a, b) } else { (b, a) };
        let friends: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM friendships WHERE user_low_id = $1 AND user_high_id = $2)",
        )
        .bind(low)
        .bind(high)
        .fetch_one(&mut *tx)
        .await
        .map_err(AppError::internal)?;
        if !friends {
            return Err(AppError::forbidden(
                "NOT_FRIENDS",
                "你们已不是好友，无法发送消息",
            ));
        }
    }

    let seq: i64 = sqlx::query_scalar(
        "UPDATE conversations SET last_seq = last_seq + 1, updated_at = now() \
         WHERE id = $1 RETURNING last_seq",
    )
    .bind(conv.id)
    .fetch_one(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let message_id = Uuid::new_v4();
    let created_at: DateTime<Utc> = sqlx::query_scalar(
        "INSERT INTO messages (id, conversation_id, seq, sender_id, client_msg_id, kind, content) \
         VALUES ($1, $2, $3, $4, $5, 'text', $6) RETURNING created_at",
    )
    .bind(message_id)
    .bind(conv.id)
    .bind(seq)
    .bind(sender_id)
    .bind(input.client_msg_id)
    .bind(&input.content)
    .fetch_one(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let dto = MessageDto {
        id: message_id,
        conversation_id: conv.id,
        seq,
        sender_id,
        sender: sender.clone(),
        client_msg_id: input.client_msg_id,
        kind: "text".to_owned(),
        content: input.content,
        created_at,
    };
    sqlx::query(
        "UPDATE conversations SET last_message_id = $2, last_message_at = $3, updated_at = now() WHERE id = $1",
    )
    .bind(conv.id)
    .bind(message_id)
    .bind(created_at)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let payload = json!({ "message": dto });
    sqlx::query(
        "INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload) \
         VALUES ($1, 'message', $1, 'message.created', $2)",
    )
    .bind(message_id)
    .bind(&payload)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let recipients: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND left_at IS NULL",
    )
    .bind(conv.id)
    .fetch_all(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    // All writes and the outbox row commit atomically.
    tx.commit().await.map_err(AppError::internal)?;

    let _ = state.hub.send(HubEvent::new(
        recipients,
        origin_ws,
        json!({ "type": "message.created", "message": dto }),
    ));
    state.outbox_notify.notify_one();
    Ok((dto, false))
}

pub async fn read_conversation(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
    requested_seq: i64,
) -> Result<ReadResult, AppError> {
    if requested_seq < 0 {
        return Err(AppError::validation_field("read_seq", "已读位置不能为负数"));
    }
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let updated: Option<i64> = sqlx::query_scalar(
        "UPDATE conversation_members m \
         SET last_read_seq = GREATEST(m.last_read_seq, LEAST($3, c.last_seq)) \
         FROM conversations c \
         WHERE c.id = m.conversation_id AND m.conversation_id = $1 AND m.user_id = $2 \
           AND m.left_at IS NULL \
         RETURNING m.last_read_seq",
    )
    .bind(conversation_id)
    .bind(user_id)
    .bind(requested_seq)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let Some(read_seq) = updated else {
        tx.rollback().await.ok();
        return Err(AppError::not_found(
            "CONVERSATION_NOT_FOUND",
            "会话不存在或当前不可访问",
        ));
    };
    let unread_count = unread_for(&mut tx, conversation_id, user_id).await?;
    let recipients: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND left_at IS NULL",
    )
    .bind(conversation_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    tx.commit().await.map_err(AppError::internal)?;
    let result = ReadResult {
        conversation_id,
        read_seq,
        unread_count,
    };
    let _ = state.hub.send(HubEvent::new(
        recipients,
        None,
        json!({
            "type": "conversation.read", "conversation_id": conversation_id,
            "user_id": user_id, "read_seq": read_seq, "unread_count": unread_count
        }),
    ));
    Ok(result)
}

pub async fn unread_for(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<i64, AppError> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages m \
         JOIN conversation_members cm ON cm.conversation_id = m.conversation_id \
         WHERE m.conversation_id = $1 AND cm.user_id = $2 \
           AND m.seq > cm.last_read_seq AND m.seq > cm.joined_seq AND m.sender_id <> $2",
    )
    .bind(conversation_id)
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(AppError::internal)
}

pub async fn message_by_id(pool: &PgPool, id: Uuid) -> Result<Option<MessageDto>, AppError> {
    let row: Option<MessageRow> = sqlx::query_as(&format!("{MESSAGE_SELECT} WHERE m.id = $1"))
        .bind(id)
        .fetch_optional(pool)
        .await
        .map_err(AppError::internal)?;
    Ok(row.map(MessageRow::into_dto))
}

pub fn event_json(event_type: &str, fields: Value) -> Value {
    let mut object = serde_json::Map::new();
    object.insert("type".to_owned(), Value::String(event_type.to_owned()));
    if let Value::Object(extra) = fields {
        object.extend(extra);
    }
    Value::Object(object)
}
