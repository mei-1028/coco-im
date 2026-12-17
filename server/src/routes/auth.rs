use axum::{
    Json,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{
    auth::{
        AuthUser, hash_password, issue_token, normalize_username, validate_display_name,
        validate_password, verify_password,
    },
    error::AppError,
    routes::ApiJson,
    state::AppState,
};

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct UserMe {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub created_at: DateTime<Utc>,
}

#[derive(FromRow)]
struct AuthRecord {
    id: Uuid,
    username: String,
    display_name: String,
    password_hash: String,
    created_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub struct AuthResult {
    pub token: String,
    pub expires_at: DateTime<Utc>,
    pub user: UserMe,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterRequest {
    pub username: String,
    pub display_name: String,
    pub password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateMeRequest {
    pub display_name: String,
}

fn auth_response(status: StatusCode, result: AuthResult) -> Response {
    let mut response = (status, Json(result)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn build_auth_result(
    state: &AppState,
    user: UserMe,
    id: Uuid,
    username: &str,
) -> Result<AuthResult, AppError> {
    let (token, expires_at) = issue_token(
        id,
        username,
        &state.config.jwt_secret,
        state.config.jwt_ttl_secs,
    )?;
    Ok(AuthResult {
        token,
        expires_at,
        user,
    })
}

pub async fn register(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<RegisterRequest>,
) -> Result<Response, AppError> {
    let username = normalize_username(&payload.username)?;
    let display_name = validate_display_name(&payload.display_name)?;
    validate_password(&payload.password)?;
    let password_hash = hash_password(payload.password).await?;
    let id = Uuid::new_v4();

    let inserted = sqlx::query_as::<_, UserMe>(
        "INSERT INTO users (id, username, display_name, password_hash) \
         VALUES ($1, $2, $3, $4) RETURNING id, username, display_name, created_at",
    )
    .bind(id)
    .bind(&username)
    .bind(&display_name)
    .bind(&password_hash)
    .fetch_one(&state.db)
    .await;

    let user = match inserted {
        Ok(user) => user,
        Err(sqlx::Error::Database(db_err)) if db_err.is_unique_violation() => {
            return Err(AppError::conflict("USERNAME_TAKEN", "用户名已被使用"));
        }
        Err(err) => return Err(AppError::internal(err)),
    };
    tracing::info!(user_id = %user.id, "user registered");
    let result = build_auth_result(&state, user, id, &username)?;
    Ok(auth_response(StatusCode::CREATED, result))
}

pub async fn login(
    State(state): State<AppState>,
    ApiJson(payload): ApiJson<LoginRequest>,
) -> Result<Response, AppError> {
    let username =
        normalize_username(payload.username.trim()).map_err(|_| AppError::invalid_credentials())?;
    let record = sqlx::query_as::<_, AuthRecord>(
        "SELECT id, username, display_name, password_hash, created_at \
         FROM users WHERE username = $1",
    )
    .bind(&username)
    .fetch_optional(&state.db)
    .await
    .map_err(AppError::internal)?;

    let Some(record) = record else {
        // One Argon2 hash for a missing account keeps the failure path comparable to
        // a wrong-password verification and avoids leaking account existence by timing.
        let _ = hash_password(payload.password).await;
        return Err(AppError::invalid_credentials());
    };
    let valid = verify_password(payload.password, record.password_hash).await?;
    if !valid {
        return Err(AppError::invalid_credentials());
    }
    let user = UserMe {
        id: record.id,
        username: record.username.clone(),
        display_name: record.display_name,
        created_at: record.created_at,
    };
    tracing::info!(user_id = %user.id, "user logged in");
    let result = build_auth_result(&state, user, record.id, &record.username)?;
    Ok(auth_response(StatusCode::OK, result))
}

pub async fn get_me(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<UserMe>, AppError> {
    let user = sqlx::query_as::<_, UserMe>(
        "SELECT id, username, display_name, created_at FROM users WHERE id = $1",
    )
    .bind(auth.id)
    .fetch_one(&state.db)
    .await
    .map_err(AppError::internal)?;
    Ok(Json(user))
}

pub async fn patch_me(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(payload): ApiJson<UpdateMeRequest>,
) -> Result<Json<UserMe>, AppError> {
    let display_name = validate_display_name(&payload.display_name)?;
    let user = sqlx::query_as::<_, UserMe>(
        "UPDATE users SET display_name = $2, updated_at = now() \
         WHERE id = $1 RETURNING id, username, display_name, created_at",
    )
    .bind(auth.id)
    .bind(&display_name)
    .fetch_optional(&state.db)
    .await
    .map_err(AppError::internal)?
    .ok_or_else(AppError::unauthorized)?;
    tracing::info!(user_id = %user.id, "profile updated");
    Ok(Json(user))
}
