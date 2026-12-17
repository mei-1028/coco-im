use std::time::Duration;

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{CloseFrame, Message, Utf8Bytes, WebSocket},
    },
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{
    auth::decode_token,
    messages::{SendInput, read_conversation, send_message},
    presence,
    routes::auth::UserMe,
    state::AppState,
};

pub async fn upgrade(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.max_message_size(32 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

fn error_value(code: &str, message: &str, client_msg_id: Option<Uuid>) -> Value {
    let mut value = json!({"type":"error","code":code,"message":message});
    if let (Some(id), Some(object)) = (client_msg_id, value.as_object_mut()) {
        object.insert("client_msg_id".into(), Value::String(id.to_string()));
    }
    value
}

async fn reject(socket: &mut WebSocket, code: &str, message: &str) {
    let _ = socket
        .send(Message::Text(
            error_value(code, message, None).to_string().into(),
        ))
        .await;
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 4001,
            reason: Utf8Bytes::from_static("authentication failed"),
        })))
        .await;
}

async fn handle_socket(mut socket: WebSocket, state: AppState) {
    let first = tokio::time::timeout(Duration::from_secs(5), socket.recv()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first else {
        reject(&mut socket, "AUTH_TIMEOUT", "需要在 5 秒内完成认证").await;
        return;
    };
    let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
        reject(&mut socket, "INVALID_JSON", "认证帧不是合法的 JSON").await;
        return;
    };
    if frame.get("type").and_then(Value::as_str) != Some("auth") {
        reject(&mut socket, "VALIDATION_ERROR", "首条消息必须是 auth").await;
        return;
    }
    let Some(token) = frame.get("token").and_then(Value::as_str) else {
        reject(&mut socket, "VALIDATION_ERROR", "auth 缺少 token").await;
        return;
    };
    let Ok(claims) = decode_token(token, &state.config.jwt_secret) else {
        reject(&mut socket, "UNAUTHORIZED", "登录状态无效或已过期").await;
        return;
    };
    let Ok(user_id) = Uuid::parse_str(&claims.sub) else {
        reject(&mut socket, "UNAUTHORIZED", "登录状态无效或已过期").await;
        return;
    };
    let user: Option<UserMe> =
        sqlx::query_as("SELECT id,username,display_name,created_at FROM users WHERE id=$1")
            .bind(user_id)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
    let Some(user) = user else {
        reject(&mut socket, "UNAUTHORIZED", "登录状态无效或已过期").await;
        return;
    };

    let conn_id = Uuid::new_v4();
    let uid = user.id;
    let username = user.username.clone();
    presence::touch(&state.redis, uid, conn_id).await;
    let (sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Value>(256);
    let _ = out_tx
        .send(json!({"type":"auth.ok","user":user,"heartbeat_interval_ms":25000}))
        .await;

    let mut hub_rx = state.hub.subscribe();
    let writer_state = state.clone();
    let mut writer = tokio::spawn(async move {
        let mut sink = sink;
        loop {
            let payload = tokio::select! {
                outbound = out_rx.recv() => match outbound { Some(v) => v, None => break },
                event = hub_rx.recv() => match event {
                    Ok(event) if event.recipients.contains(&uid) && event.exclude != Some(conn_id) => event.payload,
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        json!({"type":"error","code":"RESYNC_REQUIRED","message":"事件过快，请重新拉取会话与消息"})
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            };
            if sink
                .send(Message::Text(payload.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
        // Abort the peer reader so the cleanup path removes presence.
        let _ = writer_state;
    });

    loop {
        let incoming = tokio::select! {
            next = stream.next() => next,
            _ = &mut writer => break,
        };
        let Some(Ok(message)) = incoming else {
            break;
        };
        let Message::Text(text) = message else {
            match message {
                Message::Ping(_) | Message::Pong(_) => continue,
                Message::Close(_) => break,
                _ => {
                    let _ = out_tx
                        .send(error_value(
                            "INVALID_JSON",
                            "仅支持 UTF-8 JSON 文本帧",
                            None,
                        ))
                        .await;
                    continue;
                }
            }
        };
        let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
            let _ = out_tx
                .send(error_value("INVALID_JSON", "帧不是合法的 JSON", None))
                .await;
            continue;
        };
        let Some(kind) = frame.get("type").and_then(Value::as_str) else {
            let _ = out_tx
                .send(error_value("INVALID_JSON", "消息缺少字符串字段 type", None))
                .await;
            continue;
        };
        match kind {
            "ping" => match frame.get("nonce").and_then(Value::as_str) {
                Some(nonce) if nonce.chars().count() <= 128 => {
                    presence::touch(&state.redis, uid, conn_id).await;
                    let _ = out_tx.send(json!({"type":"pong","nonce":nonce})).await;
                }
                _ => {
                    let _ = out_tx
                        .send(error_value(
                            "VALIDATION_ERROR",
                            "nonce 必须是不超过 128 字符的字符串",
                            None,
                        ))
                        .await;
                }
            },
            "message.send" => {
                let client_msg_id = frame
                    .get("client_msg_id")
                    .and_then(Value::as_str)
                    .and_then(|v| Uuid::parse_str(v).ok());
                let parsed = (|| -> Result<SendInput, &'static str> {
                    let conversation_id = frame
                        .get("conversation_id")
                        .and_then(Value::as_str)
                        .and_then(|v| Uuid::parse_str(v).ok())
                        .ok_or("conversation_id 必须是 UUID")?;
                    let client_msg_id = client_msg_id.ok_or("client_msg_id 必须是 UUID")?;
                    let content = frame
                        .get("content")
                        .and_then(Value::as_str)
                        .ok_or("content 必须是字符串")?;
                    Ok(SendInput {
                        conversation_id,
                        client_msg_id,
                        content: content.to_owned(),
                    })
                })();
                let input = match parsed {
                    Ok(input) => input,
                    Err(message) => {
                        let _ = out_tx
                            .send(error_value("VALIDATION_ERROR", message, client_msg_id))
                            .await;
                        continue;
                    }
                };
                match send_message(&state, uid, input, Some(conn_id)).await {
                    Ok((message, duplicate)) => {
                        let _ = out_tx
                            .send(json!({
                                "type":"message.ack", "client_msg_id":message.client_msg_id,
                                "message":message, "duplicate":duplicate
                            }))
                            .await;
                    }
                    Err(err) => {
                        let _ = out_tx
                            .send(error_value(err.code, &err.message, client_msg_id))
                            .await;
                    }
                }
            }
            "conversation.read" => {
                let conversation_id = frame
                    .get("conversation_id")
                    .and_then(Value::as_str)
                    .and_then(|v| Uuid::parse_str(v).ok());
                let read_seq = frame.get("read_seq").and_then(Value::as_i64);
                let (Some(conversation_id), Some(read_seq)) = (conversation_id, read_seq) else {
                    let _ = out_tx
                        .send(error_value(
                            "VALIDATION_ERROR",
                            "conversation_id 与 read_seq 不合法",
                            None,
                        ))
                        .await;
                    continue;
                };
                if let Err(err) = read_conversation(&state, uid, conversation_id, read_seq).await {
                    let _ = out_tx.send(error_value(err.code, &err.message, None)).await;
                }
            }
            "auth" => {
                let _ = out_tx
                    .send(error_value(
                        "ALREADY_AUTHENTICATED",
                        "当前连接已完成认证",
                        None,
                    ))
                    .await;
            }
            _ => {
                let _ = out_tx
                    .send(error_value(
                        "UNKNOWN_MESSAGE_TYPE",
                        "未知的协议消息类型",
                        None,
                    ))
                    .await;
            }
        }
    }

    // Cleanup runs on every authenticated exit path; broadcast has no per-connection registry.
    writer.abort();
    presence::remove(&state.redis, uid, conn_id).await;
    tracing::debug!(user_id=%uid, username=%username, conn_id=%conn_id, "websocket disconnected");
}
