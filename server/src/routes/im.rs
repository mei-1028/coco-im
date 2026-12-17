use std::collections::{BTreeMap, HashSet};

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{
    auth::{AuthUser, normalize_username},
    error::AppError,
    hub::HubEvent,
    messages::{ReadResult, read_conversation},
    models::{MESSAGE_SELECT, MessageDto, MessageRow, UserSummary, validate_group_name},
    presence,
    routes::{ApiJson, ApiQuery},
    state::AppState,
};

type ApiResult<T> = Result<Json<T>, AppError>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SearchQuery {
    username: String,
}

#[derive(Serialize)]
pub struct SearchResponse {
    user: UserSummary,
    relationship: &'static str,
}

pub async fn search_user(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> ApiResult<SearchResponse> {
    let username = normalize_username(&query.username)?;
    let user: Option<UserSummary> =
        sqlx::query_as("SELECT id, username, display_name FROM users WHERE username = $1")
            .bind(&username)
            .fetch_optional(&state.db)
            .await
            .map_err(AppError::internal)?;
    let user = user.ok_or_else(|| AppError::not_found("USER_NOT_FOUND", "未找到该用户"))?;
    let relationship = relationship(&state.db, auth.id, user.id).await?;
    Ok(Json(SearchResponse { user, relationship }))
}

async fn relationship(pool: &PgPool, me: Uuid, other: Uuid) -> Result<&'static str, AppError> {
    if me == other {
        return Ok("none");
    }
    let (low, high) = ordered(me, other);
    let friends: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM friendships WHERE user_low_id=$1 AND user_high_id=$2)",
    )
    .bind(low)
    .bind(high)
    .fetch_one(pool)
    .await
    .map_err(AppError::internal)?;
    if friends {
        return Ok("friends");
    }
    let pending: Option<Uuid> = sqlx::query_scalar(
        "SELECT requester_id FROM friend_requests WHERE status='pending' \
         AND ((requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1)) LIMIT 1",
    )
    .bind(me).bind(other).fetch_optional(pool).await.map_err(AppError::internal)?;
    Ok(match pending {
        None => "none",
        Some(requester) if requester == me => "pending_out",
        Some(_) => "pending_in",
    })
}

fn ordered(a: Uuid, b: Uuid) -> (Uuid, Uuid) {
    if a < b { (a, b) } else { (b, a) }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateFriendRequest {
    user_id: Uuid,
}

#[derive(Serialize)]
pub struct FriendRequestView {
    id: Uuid,
    direction: String,
    status: String,
    user: UserSummary,
    created_at: DateTime<Utc>,
}

#[derive(FromRow)]
struct RequestRow {
    id: Uuid,
    direction: String,
    status: String,
    other_id: Uuid,
    other_username: String,
    other_display_name: String,
    created_at: DateTime<Utc>,
}

impl RequestRow {
    fn view(self) -> FriendRequestView {
        FriendRequestView {
            id: self.id,
            direction: self.direction,
            status: self.status,
            user: UserSummary {
                id: self.other_id,
                username: self.other_username,
                display_name: self.other_display_name,
            },
            created_at: self.created_at,
        }
    }
}

#[derive(Serialize)]
pub struct FriendRequestEnvelope {
    request: FriendRequestView,
}

pub async fn create_friend_request(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(payload): ApiJson<CreateFriendRequest>,
) -> Result<Response, AppError> {
    if payload.user_id == auth.id {
        return Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "CANNOT_FRIEND_SELF",
            "不能添加自己为好友",
        ));
    }
    let target: Option<UserSummary> =
        sqlx::query_as("SELECT id, username, display_name FROM users WHERE id=$1")
            .bind(payload.user_id)
            .fetch_optional(&state.db)
            .await
            .map_err(AppError::internal)?;
    let target = target.ok_or_else(|| AppError::not_found("USER_NOT_FOUND", "未找到该用户"))?;
    match relationship(&state.db, auth.id, target.id).await? {
        "friends" => return Err(AppError::conflict("ALREADY_FRIENDS", "你们已经是好友")),
        "pending_out" => {
            return Err(AppError::conflict(
                "REQUEST_PENDING",
                "好友申请已发送，请等待对方处理",
            ));
        }
        "pending_in" => {
            return Err(AppError::conflict(
                "REVERSE_PENDING",
                "对方已向你发送申请，请直接接受",
            ));
        }
        _ => {}
    }
    let id = Uuid::new_v4();
    let created_at: DateTime<Utc> = sqlx::query_scalar(
        "INSERT INTO friend_requests (id, requester_id, addressee_id) VALUES ($1,$2,$3) RETURNING created_at",
    )
    .bind(id).bind(auth.id).bind(target.id)
    .fetch_one(&state.db).await.map_err(|err| {
        if matches!(&err, sqlx::Error::Database(e) if e.is_unique_violation()) {
            AppError::conflict("REQUEST_PENDING", "好友申请已存在")
        } else { AppError::internal(err) }
    })?;
    let requester: UserSummary =
        sqlx::query_as("SELECT id, username, display_name FROM users WHERE id=$1")
            .bind(auth.id)
            .fetch_one(&state.db)
            .await
            .map_err(AppError::internal)?;
    let view = FriendRequestView {
        id,
        direction: "outgoing".into(),
        status: "pending".into(),
        user: target.clone(),
        created_at,
    };
    let _ = state.hub.send(HubEvent::new(
        vec![target.id], None,
        json!({"type":"friend.request","request":{"id":id,"from":requester,"created_at":created_at}}),
    ));
    tracing::info!(request_id=%id, "friend request created");
    Ok((
        StatusCode::CREATED,
        Json(FriendRequestEnvelope { request: view }),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectionQuery {
    #[serde(default = "default_direction")]
    direction: String,
}

fn default_direction() -> String {
    "incoming".into()
}

pub async fn list_friend_requests(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiQuery(query): ApiQuery<DirectionQuery>,
) -> ApiResult<serde_json::Value> {
    let incoming = match query.direction.as_str() {
        "incoming" => true,
        "outgoing" => false,
        _ => {
            return Err(AppError::validation_field(
                "direction",
                "direction 只能是 incoming 或 outgoing",
            ));
        }
    };
    let rows: Vec<RequestRow> = sqlx::query_as(
        "SELECT r.id, CASE WHEN r.requester_id=$1 THEN 'outgoing' ELSE 'incoming' END AS direction, \
         r.status, u.id AS other_id, u.username AS other_username, u.display_name AS other_display_name, r.created_at \
         FROM friend_requests r JOIN users u ON u.id = CASE WHEN r.requester_id=$1 THEN r.addressee_id ELSE r.requester_id END \
         WHERE r.status='pending' AND (CASE WHEN $2 THEN r.addressee_id=$1 ELSE r.requester_id=$1 END) \
         ORDER BY r.created_at DESC, r.id ASC",
    )
    .bind(auth.id).bind(incoming).fetch_all(&state.db).await.map_err(AppError::internal)?;
    let items: Vec<FriendRequestView> = rows.into_iter().map(RequestRow::view).collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(FromRow)]
struct RequestLock {
    requester_id: Uuid,
    addressee_id: Uuid,
    status: String,
}

fn valid_request_id(raw: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(raw).map_err(|_| AppError::validation_field("id", "好友申请 ID 不合法"))
}

pub async fn accept_friend_request(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
) -> ApiResult<Value> {
    let request_id = valid_request_id(&raw_id)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let req: Option<RequestLock> = sqlx::query_as(
        "SELECT requester_id, addressee_id, status FROM friend_requests WHERE id=$1 FOR UPDATE",
    )
    .bind(request_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let req =
        req.ok_or_else(|| AppError::not_found("FRIEND_REQUEST_NOT_FOUND", "好友申请不存在"))?;
    if req.addressee_id != auth.id {
        return Err(AppError::forbidden("FORBIDDEN", "只有收件人可以接受该申请"));
    }
    if req.status != "pending" {
        return Err(AppError::conflict(
            "REQUEST_NOT_PENDING",
            "该好友申请已处理",
        ));
    }
    sqlx::query("UPDATE friend_requests SET status='accepted', responded_at=now() WHERE id=$1")
        .bind(request_id)
        .execute(&mut *tx)
        .await
        .map_err(AppError::internal)?;
    let (low, high) = ordered(req.requester_id, req.addressee_id);
    sqlx::query(
        "INSERT INTO friendships (user_low_id,user_high_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    )
    .bind(low)
    .bind(high)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let new_conv_id = Uuid::new_v4();
    let (conversation_id,): (Uuid,) = sqlx::query_as(
        "INSERT INTO conversations (id,kind,direct_user_a,direct_user_b) VALUES ($1,'direct',$2,$3) \
         ON CONFLICT (direct_user_a,direct_user_b) WHERE kind='direct' \
         DO UPDATE SET updated_at=excluded.updated_at RETURNING id",
    ).bind(new_conv_id).bind(low).bind(high).fetch_one(&mut *tx).await.map_err(AppError::internal)?;
    for uid in [req.requester_id, req.addressee_id] {
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id,user_id,role) VALUES ($1,$2,'member') \
             ON CONFLICT (conversation_id,user_id) DO NOTHING",
        ).bind(conversation_id).bind(uid).execute(&mut *tx).await.map_err(AppError::internal)?;
    }
    let requester: UserSummary =
        sqlx::query_as("SELECT id,username,display_name FROM users WHERE id=$1")
            .bind(req.requester_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(AppError::internal)?;
    let addressee: UserSummary =
        sqlx::query_as("SELECT id,username,display_name FROM users WHERE id=$1")
            .bind(req.addressee_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(AppError::internal)?;
    tx.commit().await.map_err(AppError::internal)?;
    let _ = state.hub.send(HubEvent::new(
        vec![req.requester_id], None,
        json!({"type":"friend.accepted","friend":addressee,"conversation_id":conversation_id,"request_id":request_id}),
    ));
    let _ = state.hub.send(HubEvent::new(
        vec![req.addressee_id], None,
        json!({"type":"friend.accepted","friend":requester,"conversation_id":conversation_id,"request_id":request_id}),
    ));
    notify_conversation(
        &state,
        conversation_id,
        &[req.requester_id, req.addressee_id],
        None,
        Some("friend.accepted"),
    )
    .await;
    tracing::info!(request_id=%request_id, conversation_id=%conversation_id, "friend request accepted");
    Ok(Json(json!({
        "request_id": request_id, "friend": requester, "conversation_id": conversation_id
    })))
}

pub async fn reject_friend_request(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
) -> ApiResult<Value> {
    let request_id = valid_request_id(&raw_id)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let req: Option<RequestLock> = sqlx::query_as(
        "SELECT requester_id, addressee_id, status FROM friend_requests WHERE id=$1 FOR UPDATE",
    )
    .bind(request_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let req =
        req.ok_or_else(|| AppError::not_found("FRIEND_REQUEST_NOT_FOUND", "好友申请不存在"))?;
    if req.addressee_id != auth.id {
        return Err(AppError::forbidden("FORBIDDEN", "只有收件人可以拒绝该申请"));
    }
    if req.status != "pending" {
        return Err(AppError::conflict(
            "REQUEST_NOT_PENDING",
            "该好友申请已处理",
        ));
    }
    sqlx::query("UPDATE friend_requests SET status='rejected', responded_at=now() WHERE id=$1")
        .bind(request_id)
        .execute(&mut *tx)
        .await
        .map_err(AppError::internal)?;
    tx.commit().await.map_err(AppError::internal)?;
    Ok(Json(json!({"request_id":request_id,"status":"rejected"})))
}

#[derive(Debug, Clone, Serialize)]
pub struct FriendView {
    #[serde(flatten)]
    pub user: UserSummary,
    pub online: bool,
    pub since: DateTime<Utc>,
}

pub async fn list_friends(State(state): State<AppState>, auth: AuthUser) -> ApiResult<Value> {
    #[derive(FromRow)]
    struct FriendRow {
        id: Uuid,
        username: String,
        display_name: String,
        created_at: DateTime<Utc>,
    }
    let users: Vec<FriendRow> = sqlx::query_as(
        "SELECT u.id,u.username,u.display_name,f.created_at FROM friendships f \
         JOIN users u ON u.id = CASE WHEN f.user_low_id=$1 THEN f.user_high_id ELSE f.user_low_id END \
         WHERE f.user_low_id=$1 OR f.user_high_id=$1 ORDER BY u.display_name,u.id",
    ).bind(auth.id).fetch_all(&state.db).await.map_err(AppError::internal)?;
    let mut items = Vec::with_capacity(users.len());
    for row in users {
        let online = presence::is_online(&state.redis, row.id).await;
        items.push(FriendView {
            user: UserSummary {
                id: row.id,
                username: row.username,
                display_name: row.display_name,
            },
            online,
            since: row.created_at,
        });
    }
    Ok(Json(json!({"items":items})))
}

pub async fn delete_friend(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let other = valid_user_id(&raw_id)?;
    if other != auth.id {
        let (low, high) = ordered(auth.id, other);
        sqlx::query("DELETE FROM friendships WHERE user_low_id=$1 AND user_high_id=$2")
            .bind(low)
            .bind(high)
            .execute(&state.db)
            .await
            .map_err(AppError::internal)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

fn valid_user_id(raw: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(raw).map_err(|_| AppError::validation_field("user_id", "用户 ID 不合法"))
}

fn valid_conversation_id(raw: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(raw)
        .map_err(|_| AppError::validation_field("conversation_id", "会话 ID 不合法"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateGroupRequest {
    name: String,
    member_ids: Vec<Uuid>,
}

pub async fn create_group(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(payload): ApiJson<CreateGroupRequest>,
) -> Result<Response, AppError> {
    let name = validate_group_name(&payload.name)?;
    let others: HashSet<Uuid> = payload
        .member_ids
        .into_iter()
        .filter(|id| *id != auth.id)
        .collect();
    if others.is_empty() || others.len() > 199 {
        return Err(AppError::validation_field(
            "member_ids",
            "至少选择 1 名其他成员，且群成员总数不超过 200",
        ));
    }
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let other_ids: Vec<Uuid> = others.into_iter().collect();
    let existing: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ANY($1)")
        .bind(&other_ids)
        .fetch_one(&mut *tx)
        .await
        .map_err(AppError::internal)?;
    if existing != other_ids.len() as i64 {
        return Err(AppError::not_found("USER_NOT_FOUND", "部分成员不存在"));
    }
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO conversations (id,kind,name) VALUES ($1,'group',$2)")
        .bind(id)
        .bind(&name)
        .execute(&mut *tx)
        .await
        .map_err(AppError::internal)?;
    let mut all = other_ids;
    all.push(auth.id);
    sqlx::query(
        "INSERT INTO conversation_members (conversation_id,user_id,role) \
         SELECT $1,id,CASE WHEN id=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::uuid[]) AS id",
    )
    .bind(id)
    .bind(auth.id)
    .bind(&all)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    tx.commit().await.map_err(AppError::internal)?;
    notify_conversation(&state, id, &all, None, Some("group.created")).await;
    tracing::info!(conversation_id=%id, "group created");
    let detail = load_detail(&state, id).await?;
    Ok((StatusCode::CREATED, Json(detail)).into_response())
}

async fn notify_conversation(
    state: &AppState,
    conversation_id: Uuid,
    recipients: &[Uuid],
    exclude: Option<Uuid>,
    reason: Option<&str>,
) {
    if recipients.is_empty() {
        return;
    }
    let payload = match reason {
        Some(reason) => {
            json!({"type":"conversation.updated","conversation_id":conversation_id,"reason":reason})
        }
        None => json!({"type":"conversation.updated","conversation_id":conversation_id}),
    };
    let _ = state
        .hub
        .send(HubEvent::new(recipients.to_vec(), exclude, payload));
}

#[derive(FromRow)]
struct DetailRow {
    id: Uuid,
    kind: String,
    name: Option<String>,
    last_seq: i64,
    created_at: DateTime<Utc>,
    direct_user_a: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemberView {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub role: String,
    pub online: bool,
    pub joined_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub struct ConversationDetail {
    id: Uuid,
    kind: String,
    title: String,
    name: Option<String>,
    owner_id: Option<Uuid>,
    last_seq: i64,
    created_at: DateTime<Utc>,
    members: Vec<MemberView>,
}

async fn load_members(
    state: &AppState,
    conversation_id: Uuid,
) -> Result<Vec<MemberView>, AppError> {
    let rows: Vec<(Uuid, String, String, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT u.id,u.username,u.display_name,m.role,m.joined_at FROM conversation_members m \
         JOIN users u ON u.id=m.user_id WHERE m.conversation_id=$1 AND m.left_at IS NULL \
         ORDER BY m.joined_at ASC, u.id ASC",
    )
    .bind(conversation_id)
    .fetch_all(&state.db)
    .await
    .map_err(AppError::internal)?;
    let mut members = Vec::with_capacity(rows.len());
    for (id, username, display_name, role, joined_at) in rows {
        let online = presence::is_online(&state.redis, id).await;
        members.push(MemberView {
            id,
            username,
            display_name,
            role,
            online,
            joined_at,
        });
    }
    Ok(members)
}

async fn load_detail(
    state: &AppState,
    conversation_id: Uuid,
) -> Result<ConversationDetail, AppError> {
    let row: Option<DetailRow> = sqlx::query_as(
        "SELECT id,kind,name,last_seq,created_at,direct_user_a FROM conversations WHERE id=$1",
    )
    .bind(conversation_id)
    .fetch_optional(&state.db)
    .await
    .map_err(AppError::internal)?;
    let row = row.ok_or_else(|| AppError::not_found("CONVERSATION_NOT_FOUND", "会话不存在"))?;
    let members = load_members(state, conversation_id).await?;
    let owner_id = members.iter().find(|m| m.role == "owner").map(|m| m.id);
    let title = if row.kind == "group" {
        row.name.clone().unwrap_or_default()
    } else {
        let peer = members
            .iter()
            .find(|m| m.id != row.direct_user_a.unwrap_or_default())
            .or_else(|| members.first());
        peer.map(|m| m.display_name.clone()).unwrap_or_default()
    };
    Ok(ConversationDetail {
        id: row.id,
        kind: row.kind,
        title,
        name: row.name,
        owner_id,
        last_seq: row.last_seq,
        created_at: row.created_at,
        members,
    })
}

#[derive(Serialize)]
pub struct PeerView {
    id: Uuid,
    username: String,
    display_name: String,
}

#[derive(Serialize)]
pub struct GroupView {
    id: Uuid,
    name: String,
    owner_id: Uuid,
    member_count: i64,
}

#[derive(Serialize)]
pub struct ConversationSummary {
    id: Uuid,
    kind: String,
    title: String,
    last_seq: i64,
    last_message: Option<MessageDto>,
    last_message_at: Option<DateTime<Utc>>,
    unread_count: i64,
    can_send: bool,
    peer: Option<PeerView>,
    group: Option<GroupView>,
    created_at: DateTime<Utc>,
}

pub async fn list_conversations(State(state): State<AppState>, auth: AuthUser) -> ApiResult<Value> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT c.id FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id \
         WHERE m.user_id=$1 AND m.left_at IS NULL \
         ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC, c.id ASC",
    )
    .bind(auth.id)
    .fetch_all(&state.db)
    .await
    .map_err(AppError::internal)?;
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(summary) = summary_for(&state, auth.id, id).await? {
            items.push(summary);
        }
    }
    Ok(Json(json!({"items":items})))
}

async fn summary_for(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
) -> Result<Option<ConversationSummary>, AppError> {
    #[derive(FromRow)]
    struct Row {
        id: Uuid,
        kind: String,
        name: Option<String>,
        last_seq: i64,
        last_message_id: Option<Uuid>,
        last_message_at: Option<DateTime<Utc>>,
        created_at: DateTime<Utc>,
        direct_user_a: Option<Uuid>,
        direct_user_b: Option<Uuid>,
    }
    let row: Option<Row> = sqlx::query_as(
        "SELECT c.id,c.kind,c.name,c.last_seq,c.last_message_id,c.last_message_at,c.created_at,c.direct_user_a,c.direct_user_b \
         FROM conversations c JOIN conversation_members m ON m.conversation_id=c.id \
         WHERE c.id=$1 AND m.user_id=$2 AND m.left_at IS NULL",
    ).bind(conversation_id).bind(user_id).fetch_optional(&state.db).await.map_err(AppError::internal)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let unread_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id \
         WHERE m.conversation_id=$1 AND cm.user_id=$2 AND m.seq>cm.last_read_seq \
           AND m.seq>cm.joined_seq AND m.sender_id<>$2",
    ).bind(conversation_id).bind(user_id).fetch_one(&state.db).await.map_err(AppError::internal)?;
    let last_message = match row.last_message_id {
        Some(id) => {
            let msg: Option<MessageRow> =
                sqlx::query_as(&format!("{MESSAGE_SELECT} WHERE m.id=$1"))
                    .bind(id)
                    .fetch_optional(&state.db)
                    .await
                    .map_err(AppError::internal)?;
            msg.map(MessageRow::into_dto)
        }
        None => None,
    };
    if row.kind == "group" {
        let owner_id: Uuid = sqlx::query_scalar(
            "SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND role='owner' AND left_at IS NULL",
        ).bind(conversation_id).fetch_one(&state.db).await.map_err(AppError::internal)?;
        let member_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM conversation_members WHERE conversation_id=$1 AND left_at IS NULL",
        ).bind(conversation_id).fetch_one(&state.db).await.map_err(AppError::internal)?;
        let name = row.name.unwrap_or_default();
        Ok(Some(ConversationSummary {
            id: row.id,
            kind: row.kind,
            title: name.clone(),
            last_seq: row.last_seq,
            last_message,
            last_message_at: row.last_message_at,
            unread_count,
            can_send: true,
            peer: None,
            group: Some(GroupView {
                id: row.id,
                name,
                owner_id,
                member_count,
            }),
            created_at: row.created_at,
        }))
    } else {
        let (Some(a), Some(b)) = (row.direct_user_a, row.direct_user_b) else {
            return Err(AppError::internal(
                "direct conversation missing participants",
            ));
        };
        let peer_id = if a == user_id { b } else { a };
        let peer: UserSummary =
            sqlx::query_as("SELECT id,username,display_name FROM users WHERE id=$1")
                .bind(peer_id)
                .fetch_one(&state.db)
                .await
                .map_err(AppError::internal)?;
        let can_send: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM friendships WHERE user_low_id=$1 AND user_high_id=$2)",
        )
        .bind(a)
        .bind(b)
        .fetch_one(&state.db)
        .await
        .map_err(AppError::internal)?;
        Ok(Some(ConversationSummary {
            id: row.id,
            kind: row.kind,
            title: peer.display_name.clone(),
            last_seq: row.last_seq,
            last_message,
            last_message_at: row.last_message_at,
            unread_count,
            can_send,
            peer: Some(PeerView {
                id: peer.id,
                username: peer.username,
                display_name: peer.display_name,
            }),
            group: None,
            created_at: row.created_at,
        }))
    }
}

pub async fn list_members(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
) -> ApiResult<Value> {
    let id = valid_conversation_id(&raw_id)?;
    require_active(&state, id, auth.id).await?;
    let items = load_members(&state, id).await?;
    Ok(Json(json!({"items":items})))
}

async fn require_active(
    state: &AppState,
    conversation_id: Uuid,
    user_id: Uuid,
) -> Result<(), AppError> {
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL)",
    ).bind(conversation_id).bind(user_id).fetch_one(&state.db).await.map_err(AppError::internal)?;
    if active {
        Ok(())
    } else {
        Err(AppError::not_found(
            "CONVERSATION_NOT_FOUND",
            "会话不存在或当前不可访问",
        ))
    }
}

#[derive(FromRow)]
struct LockedConversation {
    kind: String,
    last_seq: i64,
}

async fn lock_group(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: Uuid,
    actor: Uuid,
) -> Result<(LockedConversation, String), AppError> {
    let conv: Option<LockedConversation> =
        sqlx::query_as("SELECT kind,last_seq FROM conversations WHERE id=$1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(AppError::internal)?;
    let conv = conv
        .ok_or_else(|| AppError::not_found("CONVERSATION_NOT_FOUND", "会话不存在或当前不可访问"))?;
    if conv.kind != "group" {
        return Err(AppError::forbidden("FORBIDDEN", "该操作仅适用于群聊"));
    }
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL",
    ).bind(id).bind(actor).fetch_optional(&mut **tx).await.map_err(AppError::internal)?;
    let role = role
        .ok_or_else(|| AppError::not_found("CONVERSATION_NOT_FOUND", "会话不存在或当前不可访问"))?;
    Ok((conv, role))
}

async fn active_ids(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    id: Uuid,
) -> Result<Vec<Uuid>, AppError> {
    sqlx::query_scalar(
        "SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND left_at IS NULL",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await
    .map_err(AppError::internal)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemberInput {
    user_id: Uuid,
}

pub async fn add_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
    ApiJson(payload): ApiJson<MemberInput>,
) -> ApiResult<ConversationDetail> {
    let id = valid_conversation_id(&raw_id)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let (conv, role) = lock_group(&mut tx, id, auth.id).await?;
    if role != "owner" {
        return Err(AppError::forbidden("NOT_OWNER", "只有群主可以添加成员"));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)")
        .bind(payload.user_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(AppError::internal)?;
    if !exists {
        return Err(AppError::not_found("USER_NOT_FOUND", "用户不存在"));
    }
    let existing: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(
        "SELECT left_at FROM conversation_members WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(id)
    .bind(payload.user_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    if matches!(existing, Some(None)) {
        return Err(AppError::conflict("ALREADY_MEMBER", "该用户已是群成员"));
    }
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM conversation_members WHERE conversation_id=$1 AND left_at IS NULL",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    if count >= 200 {
        return Err(AppError::conflict("GROUP_FULL", "群成员已达 200 人上限"));
    }
    if existing.is_some() {
        sqlx::query(
            "UPDATE conversation_members SET role='member',joined_at=now(),joined_seq=$3,last_read_seq=$3,left_at=NULL \
             WHERE conversation_id=$1 AND user_id=$2",
        ).bind(id).bind(payload.user_id).bind(conv.last_seq).execute(&mut *tx).await.map_err(AppError::internal)?;
    } else {
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id,user_id,role,joined_seq,last_read_seq) VALUES ($1,$2,'member',$3,$3)",
        ).bind(id).bind(payload.user_id).bind(conv.last_seq).execute(&mut *tx).await.map_err(AppError::internal)?;
    }
    let recipients = active_ids(&mut tx, id).await?;
    tx.commit().await.map_err(AppError::internal)?;
    notify_conversation(&state, id, &recipients, None, Some("member.added")).await;
    Ok(Json(load_detail(&state, id).await?))
}

pub async fn remove_member(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((raw_id, raw_target)): Path<(String, String)>,
) -> Result<StatusCode, AppError> {
    let id = valid_conversation_id(&raw_id)?;
    let target = valid_user_id(&raw_target)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let (_conv, role) = lock_group(&mut tx, id, auth.id).await?;
    if role != "owner" {
        return Err(AppError::forbidden("NOT_OWNER", "只有群主可以移除成员"));
    }
    if target == auth.id {
        return Err(AppError::forbidden(
            "FORBIDDEN",
            "群主不能移除自己，请使用退出群聊",
        ));
    }
    let target_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL",
    ).bind(id).bind(target).fetch_optional(&mut *tx).await.map_err(AppError::internal)?;
    if target_role.is_none() || target_role.as_deref() == Some("owner") {
        return Err(AppError::not_found("NOT_FOUND", "未找到该活跃普通成员"));
    }
    sqlx::query(
        "UPDATE conversation_members SET left_at=now() WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(id)
    .bind(target)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let recipients = active_ids(&mut tx, id).await?;
    tx.commit().await.map_err(AppError::internal)?;
    let _ = state.hub.send(HubEvent::new(
        vec![target],
        None,
        json!({"type":"conversation.removed","conversation_id":id,"reason":"removed"}),
    ));
    notify_conversation(&state, id, &recipients, None, Some("member.removed")).await;
    tracing::info!(conversation_id=%id, "member removed");
    Ok(StatusCode::NO_CONTENT)
}

pub async fn leave_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let id = valid_conversation_id(&raw_id)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let (_conv, role) = lock_group(&mut tx, id, auth.id).await?;
    if role == "owner" {
        let others: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM conversation_members WHERE conversation_id=$1 AND left_at IS NULL AND user_id<>$2",
        ).bind(id).bind(auth.id).fetch_one(&mut *tx).await.map_err(AppError::internal)?;
        if others > 0 {
            return Err(AppError::conflict(
                "OWNER_MUST_TRANSFER",
                "还有其它成员时群主必须先转让群主身份",
            ));
        }
    }
    sqlx::query(
        "UPDATE conversation_members SET left_at=now() WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(id)
    .bind(auth.id)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let recipients = active_ids(&mut tx, id).await?;
    tx.commit().await.map_err(AppError::internal)?;
    let _ = state.hub.send(HubEvent::new(
        vec![auth.id],
        None,
        json!({"type":"conversation.removed","conversation_id":id,"reason":"left"}),
    ));
    notify_conversation(&state, id, &recipients, None, Some("member.left")).await;
    tracing::info!(conversation_id=%id, user_id=%auth.id, "member left group");
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransferInput {
    new_owner_id: Uuid,
}

pub async fn transfer_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
    ApiJson(payload): ApiJson<TransferInput>,
) -> ApiResult<ConversationDetail> {
    let id = valid_conversation_id(&raw_id)?;
    let mut tx = state.db.begin().await.map_err(AppError::internal)?;
    let (_conv, role) = lock_group(&mut tx, id, auth.id).await?;
    if role != "owner" {
        return Err(AppError::forbidden("NOT_OWNER", "只有群主可以转让群主身份"));
    }
    if payload.new_owner_id == auth.id {
        return Err(AppError::validation_field(
            "new_owner_id",
            "新群主必须是其他活跃成员",
        ));
    }
    let target_active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL)",
    ).bind(id).bind(payload.new_owner_id).fetch_one(&mut *tx).await.map_err(AppError::internal)?;
    if !target_active {
        return Err(AppError::validation_field(
            "new_owner_id",
            "新群主必须是其他活跃成员",
        ));
    }
    // The partial unique owner index is checked per statement: demote before promoting.
    sqlx::query(
        "UPDATE conversation_members SET role='member' WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(id)
    .bind(auth.id)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    sqlx::query(
        "UPDATE conversation_members SET role='owner' WHERE conversation_id=$1 AND user_id=$2",
    )
    .bind(id)
    .bind(payload.new_owner_id)
    .execute(&mut *tx)
    .await
    .map_err(AppError::internal)?;
    let recipients = active_ids(&mut tx, id).await?;
    tx.commit().await.map_err(AppError::internal)?;
    notify_conversation(&state, id, &recipients, None, Some("owner.transferred")).await;
    tracing::info!(conversation_id=%id, "group owner transferred");
    Ok(Json(load_detail(&state, id).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadInput {
    read_seq: i64,
}

pub async fn mark_read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
    ApiJson(payload): ApiJson<ReadInput>,
) -> ApiResult<ReadResult> {
    let id = valid_conversation_id(&raw_id)?;
    Ok(Json(
        read_conversation(&state, auth.id, id, payload.read_seq).await?,
    ))
}

#[derive(Deserialize)]
pub struct PresenceQuery {
    user_ids: String,
}

pub async fn query_presence(
    State(state): State<AppState>,
    _auth: AuthUser,
    ApiQuery(query): ApiQuery<PresenceQuery>,
) -> ApiResult<Value> {
    let parts: Vec<&str> = query.user_ids.split(',').map(str::trim).collect();
    if parts.is_empty() || parts.len() > 200 || parts.iter().any(|s| s.is_empty()) {
        return Err(AppError::validation_field(
            "user_ids",
            "需要 1–200 个逗号分隔的用户 ID",
        ));
    }
    let mut ids = Vec::with_capacity(parts.len());
    for raw in parts {
        ids.push(
            Uuid::parse_str(raw)
                .map_err(|_| AppError::validation_field("user_ids", "用户 ID 不合法"))?,
        );
    }
    let mut map = BTreeMap::new();
    for id in ids {
        let online = presence::is_online(&state.redis, id).await;
        map.insert(id.to_string(), online);
    }
    Ok(Json(json!({"presence":map})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendMessageInput {
    client_msg_id: Uuid,
    content: String,
}

pub async fn post_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
    ApiJson(payload): ApiJson<SendMessageInput>,
) -> Result<Response, AppError> {
    let conversation_id = valid_conversation_id(&raw_id)?;
    let (message, duplicate) = crate::messages::send_message(
        &state,
        auth.id,
        crate::messages::SendInput {
            conversation_id,
            client_msg_id: payload.client_msg_id,
            content: payload.content,
        },
        None,
    )
    .await?;
    let status = if duplicate {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((
        status,
        Json(json!({"message":message,"duplicate":duplicate})),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    before_seq: Option<i64>,
    after_seq: Option<i64>,
    limit: Option<i64>,
}

pub async fn get_messages(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(raw_id): Path<String>,
    ApiQuery(query): ApiQuery<HistoryQuery>,
) -> ApiResult<Value> {
    let conversation_id = valid_conversation_id(&raw_id)?;
    if query.before_seq.is_some() && query.after_seq.is_some() {
        return Err(AppError::validation_field(
            "before_seq",
            "before_seq 与 after_seq 不能同时提供",
        ));
    }
    if query.before_seq.is_some_and(|v| v < 0) || query.after_seq.is_some_and(|v| v < 0) {
        return Err(AppError::validation_field("before_seq", "游标不能为负数"));
    }
    let limit = query.limit.unwrap_or(50);
    if !(1..=200).contains(&limit) {
        return Err(AppError::validation_field("limit", "limit 需在 1–200 之间"));
    }
    require_active(&state, conversation_id, auth.id).await?;
    let fetch = limit + 1;
    let (mut rows, mode): (Vec<MessageRow>, &str) = if let Some(after) = query.after_seq {
        let rows = sqlx::query_as(&format!(
            "{MESSAGE_SELECT} WHERE m.conversation_id=$1 AND m.seq>$2 ORDER BY m.seq ASC LIMIT $3"
        ))
        .bind(conversation_id)
        .bind(after)
        .bind(fetch)
        .fetch_all(&state.db)
        .await
        .map_err(AppError::internal)?;
        (rows, "after")
    } else {
        let before = query.before_seq.unwrap_or(i64::MAX);
        let mut rows: Vec<MessageRow> = sqlx::query_as(&format!(
            "{MESSAGE_SELECT} WHERE m.conversation_id=$1 AND m.seq<$2 ORDER BY m.seq DESC LIMIT $3"
        ))
        .bind(conversation_id)
        .bind(before)
        .bind(fetch)
        .fetch_all(&state.db)
        .await
        .map_err(AppError::internal)?;
        rows.reverse();
        (
            rows,
            if query.before_seq.is_some() {
                "before"
            } else {
                "latest"
            },
        )
    };
    let has_more = rows.len() > limit as usize;
    if has_more {
        if mode == "after" {
            rows.truncate(limit as usize);
        } else {
            rows.remove(0);
        }
    }
    let min_seq = rows.first().map(|m| m.seq);
    let max_seq = rows.last().map(|m| m.seq);
    let next_before_seq = if mode == "after" { None } else { min_seq };
    let next_after_seq = if mode == "after" {
        Some(max_seq.unwrap_or(query.after_seq.unwrap_or(0)))
    } else {
        None
    };
    let items: Vec<MessageDto> = rows.into_iter().map(MessageRow::into_dto).collect();
    Ok(Json(json!({
        "items":items, "has_more":has_more,
        "next_before_seq":next_before_seq, "next_after_seq":next_after_seq
    })))
}
