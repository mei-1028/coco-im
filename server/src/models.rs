use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, FromRow, PartialEq, Eq)]
pub struct UserSummary {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, FromRow)]
pub struct MessageDto {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub seq: i64,
    pub sender_id: Uuid,
    pub sender: UserSummary,
    pub client_msg_id: Uuid,
    pub kind: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

/// Flat database row joined with the sender. Converted into the nested public DTO.
#[derive(Debug, Clone, FromRow)]
pub struct MessageRow {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub seq: i64,
    pub sender_id: Uuid,
    pub sender_username: String,
    pub sender_display_name: String,
    pub client_msg_id: Uuid,
    pub kind: String,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

impl MessageRow {
    pub fn into_dto(self) -> MessageDto {
        MessageDto {
            id: self.id,
            conversation_id: self.conversation_id,
            seq: self.seq,
            sender_id: self.sender_id,
            sender: UserSummary {
                id: self.sender_id,
                username: self.sender_username,
                display_name: self.sender_display_name,
            },
            client_msg_id: self.client_msg_id,
            kind: self.kind,
            content: self.content,
            created_at: self.created_at,
        }
    }
}

pub const MESSAGE_SELECT: &str = "SELECT m.id, m.conversation_id, m.seq, m.sender_id, \
    u.username AS sender_username, u.display_name AS sender_display_name, \
    m.client_msg_id, m.kind, m.content, m.created_at \
    FROM messages m JOIN users u ON u.id = m.sender_id ";

pub fn validate_group_name(input: &str) -> Result<String, crate::error::AppError> {
    let trimmed = input.trim();
    if !(1..=60).contains(&trimmed.chars().count()) {
        return Err(crate::error::AppError::validation_field(
            "name",
            "群名称去除首尾空白后需为 1–60 个字符",
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn validate_content(input: &str) -> Result<(), crate::error::AppError> {
    if !(1..=8192).contains(&input.len()) || input.trim().is_empty() {
        return Err(crate::error::AppError::validation_field(
            "content",
            "消息内容需为 1–8192 个 UTF-8 字节且不能全为空白",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn message_and_group_validation() {
        assert!(validate_content("  hello  ").is_ok());
        assert!(validate_content("").is_err());
        assert!(validate_content(" \n\t ").is_err());
        assert!(validate_content(&"a".repeat(8192)).is_ok());
        assert!(validate_content(&"a".repeat(8193)).is_err());
        assert!(validate_content(&"可".repeat(2730)).is_ok());
        assert!(validate_content(&"可".repeat(2731)).is_err());
        assert_eq!(validate_group_name("  可可群  ").unwrap(), "可可群");
        assert!(validate_group_name("  ").is_err());
        assert!(validate_group_name(&"群".repeat(61)).is_err());
    }
}
