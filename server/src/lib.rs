pub mod auth;
pub mod config;
pub mod db;
pub mod error;
pub mod hub;
pub mod messages;
pub mod models;
pub mod outbox;
pub mod presence;
pub mod routes;
pub mod state;

use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderValue, Method, header},
    routing::{delete, get, patch, post},
};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::{DefaultOnResponse, TraceLayer},
};
use tracing::Level;
use tracing_subscriber::EnvFilter;

use crate::{
    config::AppConfig,
    state::{AppState, StartupError},
};

pub fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,coco_server=debug"));
    if std::env::var("LOG_FORMAT").as_deref() == Ok("json") {
        let _ = tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .with_target(false)
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_target(false)
            .try_init();
    }
}

pub fn build_router(state: AppState) -> Router {
    let allowed_origins = Arc::new(state.config.cors_origins.clone());
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(
            move |origin: &HeaderValue, _request_parts| {
                allowed_origins
                    .iter()
                    .any(|allowed| origin.as_bytes() == allowed.as_bytes())
            },
        ))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    let trace = TraceLayer::new_for_http().on_response(
        DefaultOnResponse::new()
            .level(Level::INFO)
            .latency_unit(tower_http::LatencyUnit::Millis),
    );

    Router::new()
        .route("/health/live", get(routes::health::live))
        .route("/health/ready", get(routes::health::ready))
        .route("/api/v1/auth/register", post(routes::auth::register))
        .route("/api/v1/auth/login", post(routes::auth::login))
        .route("/api/v1/me", get(routes::auth::get_me))
        .route("/api/v1/me", patch(routes::auth::patch_me))
        .route("/api/v1/users/search", get(routes::im::search_user))
        .route(
            "/api/v1/friend-requests",
            post(routes::im::create_friend_request).get(routes::im::list_friend_requests),
        )
        .route(
            "/api/v1/friend-requests/{id}/accept",
            post(routes::im::accept_friend_request),
        )
        .route(
            "/api/v1/friend-requests/{id}/reject",
            post(routes::im::reject_friend_request),
        )
        .route("/api/v1/friends", get(routes::im::list_friends))
        .route(
            "/api/v1/friends/{user_id}",
            delete(routes::im::delete_friend),
        )
        .route("/api/v1/groups", post(routes::im::create_group))
        .route("/api/v1/conversations", get(routes::im::list_conversations))
        .route(
            "/api/v1/conversations/{id}/members",
            get(routes::im::list_members).post(routes::im::add_member),
        )
        .route(
            "/api/v1/conversations/{id}/members/{user_id}",
            delete(routes::im::remove_member),
        )
        .route(
            "/api/v1/conversations/{id}/leave",
            post(routes::im::leave_group),
        )
        .route(
            "/api/v1/conversations/{id}/transfer",
            post(routes::im::transfer_group),
        )
        .route(
            "/api/v1/conversations/{id}/read",
            post(routes::im::mark_read),
        )
        .route(
            "/api/v1/conversations/{id}/messages",
            get(routes::im::get_messages).post(routes::im::post_message),
        )
        .route("/api/v1/presence", get(routes::im::query_presence))
        .route("/api/v1/ws", get(routes::ws::upgrade))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .layer(cors)
        .layer(trace)
        .with_state(state)
}

pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
    init_tracing();
    let config = AppConfig::from_env()?;
    let bind = config.bind;
    let state = AppState::connect(config).await?;
    let workers = state.spawn_workers();
    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!(%bind, "coco-im-server listening");
    axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    for worker in workers {
        worker.abort();
    }
    tracing::info!("coco-im-server stopped");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
    // Give in-flight responses a short moment to finish.
    tokio::time::sleep(Duration::from_millis(50)).await;
}

/// Exposed for tests that want a deterministic startup error type.
pub async fn start_state(config: AppConfig) -> Result<AppState, StartupError> {
    AppState::connect(config).await
}
