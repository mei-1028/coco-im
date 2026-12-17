use std::{fmt, net::SocketAddr};

use thiserror::Error;

pub const DEFAULT_BIND: &str = "127.0.0.1:8080";
pub const DEFAULT_JWT_TTL_SECS: i64 = 86_400;
pub const DEFAULT_CORS_ORIGINS: &str = "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,null,file://";

#[derive(Clone)]
pub struct AppConfig {
    pub bind: SocketAddr,
    pub database_url: String,
    pub redis_url: String,
    pub rabbitmq_url: String,
    pub jwt_secret: String,
    pub jwt_ttl_secs: i64,
    pub cors_origins: Vec<String>,
}

impl fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppConfig")
            .field("bind", &self.bind)
            .field("database_url", &"<redacted>")
            .field("redis_url", &"<redacted>")
            .field("rabbitmq_url", &"<redacted>")
            .field("jwt_secret", &"<redacted>")
            .field("jwt_ttl_secs", &self.jwt_ttl_secs)
            .field("cors_origins", &self.cors_origins)
            .finish()
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("required environment variable {0} is missing or empty")]
    Missing(&'static str),
    #[error("environment variable {0} is invalid: {1}")]
    Invalid(&'static str, &'static str),
}

impl AppConfig {
    /// Reads runtime configuration from the process environment (and an optional local `.env`).
    /// Missing critical secrets are fatal; there are no built-in credential defaults.
    pub fn from_env() -> Result<Self, ConfigError> {
        dotenvy::dotenv().ok();
        let bind_raw = std::env::var("APP_BIND").unwrap_or_else(|_| DEFAULT_BIND.to_owned());
        let bind = bind_raw
            .parse::<SocketAddr>()
            .map_err(|_| ConfigError::Invalid("APP_BIND", "expected ip:port"))?;

        let database_url = required_url("DATABASE_URL", &["postgres://", "postgresql://"])?;
        let redis_url = required_url("REDIS_URL", &["redis://", "rediss://"])?;
        let rabbitmq_url = required_url("RABBITMQ_URL", &["amqp://", "amqps://"])?;
        let jwt_secret = std::env::var("JWT_SECRET").unwrap_or_default();
        if jwt_secret.len() < 32 {
            return Err(ConfigError::Invalid(
                "JWT_SECRET",
                "must be at least 32 bytes",
            ));
        }
        let jwt_ttl_secs = match std::env::var("JWT_TTL_SECS") {
            Ok(raw) => raw
                .parse::<i64>()
                .ok()
                .filter(|ttl| (60..=7 * 86_400).contains(ttl))
                .ok_or(ConfigError::Invalid(
                    "JWT_TTL_SECS",
                    "expected integer seconds in [60, 604800]",
                ))?,
            Err(_) => DEFAULT_JWT_TTL_SECS,
        };
        let cors_raw =
            std::env::var("CORS_ORIGINS").unwrap_or_else(|_| DEFAULT_CORS_ORIGINS.to_owned());
        let cors_origins: Vec<String> = cors_raw
            .split(',')
            .map(str::trim)
            .filter(|origin| !origin.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        if cors_origins.is_empty() {
            return Err(ConfigError::Invalid(
                "CORS_ORIGINS",
                "at least one explicit origin is required",
            ));
        }
        for origin in &cors_origins {
            let validated = origin == "null"
                || origin.starts_with("http://")
                || origin.starts_with("https://")
                || origin == "file://";
            if !validated {
                return Err(ConfigError::Invalid(
                    "CORS_ORIGINS",
                    "entries must be http(s) origins, file:// or null",
                ));
            }
        }
        Ok(Self {
            bind,
            database_url,
            redis_url,
            rabbitmq_url,
            jwt_secret,
            jwt_ttl_secs,
            cors_origins,
        })
    }
}

fn required_url(name: &'static str, schemes: &[&str]) -> Result<String, ConfigError> {
    let value = std::env::var(name).map_err(|_| ConfigError::Missing(name))?;
    if value.is_empty() {
        return Err(ConfigError::Missing(name));
    }
    if !schemes.iter().any(|scheme| value.starts_with(scheme)) {
        return Err(ConfigError::Invalid(name, "unsupported URL scheme"));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_never_prints_secrets() {
        let cfg = AppConfig {
            bind: "127.0.0.1:8080".parse().unwrap(),
            database_url: "postgres://user:topsecret@localhost/db".into(),
            redis_url: "redis://:redissecret@localhost/0".into(),
            rabbitmq_url: "amqp://user:mqsecret@localhost/%2f".into(),
            jwt_secret: "jwt-super-secret-value-at-least-32-bytes-long".into(),
            jwt_ttl_secs: 86_400,
            cors_origins: vec!["http://localhost:5173".into()],
        };
        let rendered = format!("{cfg:?}");
        for secret in ["topsecret", "redissecret", "mqsecret", "jwt-super-secret"] {
            assert!(!rendered.contains(secret));
        }
        assert!(rendered.contains("<redacted>"));
    }
}
