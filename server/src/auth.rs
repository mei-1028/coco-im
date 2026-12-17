use argon2::{
    Argon2,
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString, rand_core::OsRng},
};
use axum::{
    extract::FromRequestParts,
    http::{header::AUTHORIZATION, request::Parts},
};
use chrono::{DateTime, Duration, Utc};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{error::AppError, state::AppState};

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: Uuid,
    #[allow(dead_code)]
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub username: String,
    pub iat: usize,
    pub exp: usize,
}

pub fn issue_token(
    user_id: Uuid,
    username: &str,
    secret: &str,
    ttl_secs: i64,
) -> Result<(String, DateTime<Utc>), AppError> {
    let now = Utc::now();
    let expires_at = now + Duration::seconds(ttl_secs);
    let claims = Claims {
        sub: user_id.to_string(),
        username: username.to_owned(),
        iat: now.timestamp() as usize,
        exp: expires_at.timestamp() as usize,
    };
    let token = encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(AppError::internal)?;
    Ok((token, expires_at))
}

pub fn decode_token(token: &str, secret: &str) -> Result<Claims, AppError> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.algorithms = vec![Algorithm::HS256];
    validation.validate_exp = true;
    validation.leeway = 0;
    validation.set_required_spec_claims(&["exp", "sub"]);
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map(|data| data.claims)
    .map_err(|_| AppError::unauthorized())
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let header = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(AppError::unauthorized)?;
        let token = header
            .strip_prefix("Bearer ")
            .filter(|token| !token.is_empty())
            .ok_or_else(AppError::unauthorized)?;
        let claims = decode_token(token, &state.config.jwt_secret)?;
        let user_id = Uuid::parse_str(&claims.sub).map_err(|_| AppError::unauthorized())?;
        let record: Option<(Uuid, String)> =
            sqlx::query_as("SELECT id, username FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_optional(&state.db)
                .await
                .map_err(AppError::internal)?;
        let (id, username) = record.ok_or_else(AppError::unauthorized)?;
        Ok(Self { id, username })
    }
}

/// Validate and canonicalize a username. Usernames are lowercase ASCII `[a-z0-9_]`.
pub fn normalize_username(input: &str) -> Result<String, AppError> {
    let normalized = input.trim().to_ascii_lowercase();
    let valid_shape = (3..=24).contains(&normalized.len())
        && normalized
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !valid_shape {
        return Err(AppError::validation_field(
            "username",
            "用户名需为 3–24 位字母、数字或下划线",
        ));
    }
    Ok(normalized)
}

pub fn validate_display_name(input: &str) -> Result<String, AppError> {
    let trimmed = input.trim();
    let length = trimmed.chars().count();
    if !(1..=40).contains(&length) {
        return Err(AppError::validation_field(
            "display_name",
            "显示名去除首尾空白后需为 1–40 个字符",
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn validate_password(input: &str) -> Result<(), AppError> {
    let length = input.len();
    if !(8..=72).contains(&length) {
        return Err(AppError::validation_field(
            "password",
            "密码长度需为 8–72 字节",
        ));
    }
    Ok(())
}

pub async fn hash_password(password: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|hash| hash.to_string())
    })
    .await
    .map_err(AppError::internal)?
    .map_err(AppError::internal)
}

pub async fn verify_password(password: String, encoded_hash: String) -> Result<bool, AppError> {
    tokio::task::spawn_blocking(move || {
        let Ok(parsed) = PasswordHash::new(&encoded_hash) else {
            return false;
        };
        Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok()
    })
    .await
    .map_err(AppError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn username_normalization_and_rules() {
        assert_eq!(normalize_username("  Alice_01 ").unwrap(), "alice_01");
        for bad in [
            "ab",
            "a-b",
            "用户名",
            "has space",
            "abcdefghijklmnopqrstuvwxy",
        ] {
            assert!(normalize_username(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn display_name_trim_and_char_count() {
        assert_eq!(validate_display_name("  可可  ").unwrap(), "可可");
        assert!(validate_display_name("   ").is_err());
        assert!(validate_display_name(&"好".repeat(40)).is_ok());
        assert!(validate_display_name(&"好".repeat(41)).is_err());
    }

    #[test]
    fn password_byte_length_bounds() {
        assert!(validate_password(&"a".repeat(8)).is_ok());
        assert!(validate_password(&"a".repeat(72)).is_ok());
        assert!(validate_password(&"a".repeat(7)).is_err());
        assert!(validate_password(&"a".repeat(73)).is_err());
    }

    #[test]
    fn jwt_roundtrip_and_expiry() {
        let secret = "unit-test-secret-value-with-at-least-32-bytes";
        let uid = Uuid::new_v4();
        let (token, _) = issue_token(uid, "alice", secret, 3600).unwrap();
        let claims = decode_token(&token, secret).unwrap();
        assert_eq!(claims.sub, uid.to_string());
        assert_eq!(claims.username, "alice");
        assert!(decode_token(&token, "wrong-secret-with-at-least-32-bytes!!").is_err());

        let expired = Claims {
            sub: uid.to_string(),
            username: "alice".into(),
            iat: 1,
            exp: 2,
        };
        let token = encode(
            &Header::new(Algorithm::HS256),
            &expired,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();
        let err = decode_token(&token, secret).unwrap_err();
        assert_eq!(err.code, "UNAUTHORIZED");
    }

    #[tokio::test]
    async fn argon2_hash_and_verify() {
        let hash = hash_password("correct horse battery staple".into())
            .await
            .unwrap();
        assert!(hash.starts_with("$argon2"));
        assert!(!hash.contains("correct horse"));
        assert!(
            verify_password("correct horse battery staple".into(), hash.clone())
                .await
                .unwrap()
        );
        assert!(
            !verify_password("wrong password".into(), hash)
                .await
                .unwrap()
        );
    }
}
