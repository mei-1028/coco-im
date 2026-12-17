//! Real-dependency integration tests for M3.
//! Requires DATABASE_URL / REDIS_URL / RABBITMQ_URL / JWT_SECRET from the server env file.

use coco_server::{build_router, config::AppConfig, state::AppState};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::{net::TcpListener, task::JoinHandle};
use uuid::Uuid;

struct TestApp {
    base: String,
    pool: PgPool,
    handle: JoinHandle<()>,
}

impl TestApp {
    async fn start() -> Self {
        let config = AppConfig::from_env().expect("server env must be available");
        let state = AppState::connect(config)
            .await
            .expect("dependencies must be reachable");
        let pool = state.db.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = build_router(state);
        let handle = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            base: format!("http://{addr}"),
            pool,
            handle,
        }
    }
}

impl Drop for TestApp {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

#[tokio::test]
async fn health_and_auth_flow_against_real_dependencies() {
    let app = TestApp::start().await;
    let client = Client::new();
    let base = &app.base;

    // ---- health ----
    let live = client
        .get(format!("{base}/health/live"))
        .send()
        .await
        .unwrap();
    assert_eq!(live.status(), StatusCode::OK);
    let live_json: Value = live.json().await.unwrap();
    assert_eq!(live_json["status"], "ok");

    let ready = client
        .get(format!("{base}/health/ready"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        ready.status(),
        StatusCode::OK,
        "all dependencies should be healthy"
    );
    let ready_json: Value = ready.json().await.unwrap();
    assert_eq!(ready_json["status"], "ready");
    for dep in ["postgres", "redis", "rabbitmq"] {
        assert_eq!(ready_json["checks"][dep], "up", "dependency {dep}");
    }
    for stat in ["outbox_pending", "outbox_published", "processed"] {
        assert!(ready_json["async"][stat].is_i64(), "async counter {stat}");
    }

    // ---- register ----
    let suffix = Uuid::new_v4().simple().to_string();
    let username = format!("it_{}", &suffix[..12]);
    let password = "CocoTest!2026";
    let register_body = json!({
        "username": format!("  {}  ", username.to_uppercase()),
        "display_name": "  集成测试用户  ",
        "password": password
    });
    let resp = client
        .post(format!("{base}/api/v1/auth/register"))
        .json(&register_body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CREATED);
    assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
    let registered: Value = resp.json().await.unwrap();
    let token = registered["token"].as_str().unwrap().to_owned();
    assert!(!token.is_empty());
    assert!(registered["expires_at"].is_string());
    assert_eq!(registered["user"]["username"], username);
    assert_eq!(registered["user"]["display_name"], "集成测试用户");
    assert!(registered["user"].get("password_hash").is_none());
    assert!(registered["user"].get("password").is_none());
    let user_id = Uuid::parse_str(registered["user"]["id"].as_str().unwrap()).unwrap();

    // ---- duplicate username, case-insensitive ----
    let duplicate_body = json!({
        "username": username.to_uppercase(),
        "display_name": "另一个人",
        "password": "AnotherPass!99"
    });
    let resp = client
        .post(format!("{base}/api/v1/auth/register"))
        .json(&duplicate_body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let duplicate_json: Value = resp.json().await.unwrap();
    assert_eq!(duplicate_json["error"]["code"], "USERNAME_TAKEN");

    // ---- validation error shape ----
    let bad_register = json!({
        "username": "ab",
        "display_name": "   ",
        "password": "short"
    });
    let resp = client
        .post(format!("{base}/api/v1/auth/register"))
        .json(&bad_register)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let bad_json: Value = resp.json().await.unwrap();
    assert_eq!(bad_json["error"]["code"], "VALIDATION_ERROR");
    assert!(bad_json["error"]["fields"].is_object());

    // ---- unknown field is rejected ----
    let unknown_field = json!({
        "username": format!("it_{}", &suffix[..10]),
        "display_name": "X",
        "password": "CocoTest!2026",
        "is_admin": true
    });
    let resp = client
        .post(format!("{base}/api/v1/auth/register"))
        .json(&unknown_field)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let unknown_json: Value = resp.json().await.unwrap();
    assert_eq!(unknown_json["error"]["code"], "VALIDATION_ERROR");

    // ---- login: wrong password, unknown user, then correct ----
    for (candidate, pwd) in [
        (username.as_str(), "WrongPass!2026"),
        ("no_such_coco_user", "WrongPass!2026"),
    ] {
        let resp = client
            .post(format!("{base}/api/v1/auth/login"))
            .json(&json!({"username": candidate, "password": pwd}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "INVALID_CREDENTIALS");
        assert_eq!(body["error"]["message"], "用户名或密码错误");
    }
    let resp = client
        .post(format!("{base}/api/v1/auth/login"))
        .json(&json!({"username": username.to_uppercase(), "password": password}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let logged_in: Value = resp.json().await.unwrap();
    let login_token = logged_in["token"].as_str().unwrap().to_owned();
    assert_eq!(logged_in["user"]["id"], user_id.to_string());

    // ---- protected profile ----
    let resp = client
        .get(format!("{base}/api/v1/me"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let me: Value = resp.json().await.unwrap();
    assert_eq!(me["id"], user_id.to_string());
    assert_eq!(me["username"], username);
    assert!(me.get("password_hash").is_none());

    for header_value in [
        None,
        Some("Bearer "),
        Some("Bearer not-a-jwt"),
        Some("Basic abc"),
    ] {
        let mut request = client.get(format!("{base}/api/v1/me"));
        if let Some(value) = header_value {
            request = request.header("authorization", value);
        }
        let resp = request.send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "UNAUTHORIZED");
    }

    // ---- update display name ----
    let resp = client
        .patch(format!("{base}/api/v1/me"))
        .header("authorization", format!("Bearer {login_token}"))
        .json(&json!({"display_name": "  新昵称  "}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let updated: Value = resp.json().await.unwrap();
    assert_eq!(updated["display_name"], "新昵称");

    let resp = client
        .patch(format!("{base}/api/v1/me"))
        .header("authorization", format!("Bearer {login_token}"))
        .json(&json!({"display_name": "   "}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let body: Value = resp.json().await.unwrap();
    assert!(body["error"]["fields"]["display_name"].is_string());

    // ---- storage: argon2 PHC, never plaintext ----
    let stored_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert!(stored_hash.starts_with("$argon2"));
    assert_ne!(stored_hash, password);
    assert!(!stored_hash.contains(password));

    // Cleanup only our generated row (users table has no dependants in M3).
    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(user_id)
        .execute(&app.pool)
        .await
        .unwrap();
}
