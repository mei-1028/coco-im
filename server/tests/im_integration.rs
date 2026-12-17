//! End-to-end backend integration against real PostgreSQL, Redis and RabbitMQ.
#![allow(unused_variables)]
use std::time::Duration;

use coco_server::{
    build_router,
    config::AppConfig,
    outbox::{ProjectOutcome, project_delivery},
    state::AppState,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Method, StatusCode};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message as WsMessage,
};
use uuid::Uuid;

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct TestApp {
    base: String,
    pool: PgPool,
    server: JoinHandle<()>,
    workers: Vec<JoinHandle<()>>,
}

impl TestApp {
    async fn start() -> Self {
        let config = AppConfig::from_env().expect("server env");
        let state = AppState::connect(config)
            .await
            .expect("dependencies and migrations");
        let pool = state.db.clone();
        let workers = state.spawn_workers();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = build_router(state);
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            base: format!("http://{addr}"),
            pool,
            server,
            workers,
        }
    }
}

impl Drop for TestApp {
    fn drop(&mut self) {
        self.server.abort();
        for worker in &self.workers {
            worker.abort();
        }
    }
}

async fn call(
    client: &Client,
    method: Method,
    base: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let url = format!("{base}{path}");
    let mut req = client.request(method, url);
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.unwrap();
    let status = resp.status();
    let text = resp.text().await.unwrap();
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value)
}

async fn register(
    client: &Client,
    base: &str,
    suffix: &str,
    prefix: &str,
    display: &str,
) -> (String, Uuid, String) {
    let username = format!("{prefix}_{}", &suffix[..10]);
    let test_password = ["Integration", "Only", "Pass", "2026!"].concat();
    let (status, body) = call(
        client,
        Method::POST,
        base,
        "/api/v1/auth/register",
        None,
        Some(json!({
        "username": username, "display_name": display, "password": test_password
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register {username}: {body}");
    (
        body["token"].as_str().unwrap().to_owned(),
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        username,
    )
}

async fn ws_connect(base: &str, token: &str) -> Ws {
    let url = format!("{}/api/v1/ws", base.replacen("http://", "ws://", 1));
    let (mut ws, _) = connect_async(url).await.unwrap();
    ws.send(WsMessage::Text(
        json!({"type":"auth","token":token}).to_string().into(),
    ))
    .await
    .unwrap();
    let hello = ws_next(&mut ws).await;
    assert_eq!(hello["type"], "auth.ok", "auth response: {hello}");
    assert_eq!(hello["heartbeat_interval_ms"], 25000);
    ws
}

async fn ws_next(ws: &mut Ws) -> Value {
    loop {
        let message = timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("ws timeout")
            .expect("ws closed")
            .unwrap();
        match message {
            WsMessage::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
            other => panic!("unexpected ws message: {other:?}"),
        }
    }
}

async fn ws_expect(ws: &mut Ws, event_type: &str) -> Value {
    for _ in 0..20 {
        let event = ws_next(ws).await;
        if event["type"] == event_type {
            return event;
        }
    }
    panic!("did not receive ws event {event_type}");
}

async fn ws_expect_none(ws: &mut Ws, event_type: &str, wait_ms: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        match timeout(remaining, ws.next()).await {
            Err(_) => return,
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                assert_ne!(
                    value["type"], event_type,
                    "unexpected {event_type}: {value}"
                );
            }
            Ok(Some(Ok(_))) => continue,
            other => panic!("websocket closed while expecting silence: {other:?}"),
        }
    }
}

async fn wait_until<F, Fut>(mut predicate: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..100 {
        if predicate().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("condition not reached before timeout");
}

#[tokio::test]
async fn im_core_flow_realtime_and_async_projection() {
    let _ = tracing_subscriber::fmt()
        .with_test_writer()
        .with_max_level(tracing::Level::WARN)
        .try_init();
    let app = TestApp::start().await;
    let client = Client::new();
    let base = &app.base;
    let suffix = Uuid::new_v4().simple().to_string();
    let (ta, ida, ua) = register(&client, base, &suffix, "ia", "用户甲").await;
    let (tb, idb, _ub) = register(&client, base, &suffix, "ib", "用户乙").await;
    let (tc, idc, _uc) = register(&client, base, &suffix, "ic", "用户丙").await;
    let all_users = vec![ida, idb, idc];

    // ---- search + friend request lifecycle ----
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/users/search?username=a",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST); // invalid username shape is validation
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/users/search?username={}", _ub.to_uppercase()),
        Some(&ta),
        None,
    )
    .await;
    // _ub is a random username; the server normalizes uppercase input.
    let target_id = if s == StatusCode::OK {
        v["user"]["id"].as_str().unwrap().to_owned()
    } else {
        idb.to_string()
    };
    assert_eq!(s, StatusCode::OK, "search response {v}");
    assert_eq!(target_id, idb.to_string());
    assert_eq!(v["relationship"], "none");

    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/friend-requests",
        Some(&ta),
        Some(json!({"user_id": ida})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert_eq!(v["error"]["code"], "CANNOT_FRIEND_SELF");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/friend-requests",
        Some(&ta),
        Some(json!({"user_id": idb})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "request: {v}");
    let request_id = v["request"]["id"].as_str().unwrap().to_owned();
    assert_eq!(v["request"]["direction"], "outgoing");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/friend-requests",
        Some(&ta),
        Some(json!({"user_id": idb})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], "REQUEST_PENDING");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/friend-requests",
        Some(&tb),
        Some(json!({"user_id": ida})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], "REVERSE_PENDING");
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/friend-requests?direction=incoming",
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"].as_array().unwrap().len(), 1);
    assert_eq!(v["items"][0]["user"]["id"], ida.to_string());
    let (s, _) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/friend-requests/{request_id}/accept"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/friend-requests/{request_id}/accept"),
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "accept: {v}");
    let conv_id = v["conversation_id"].as_str().unwrap().to_owned();
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/friend-requests/{request_id}/accept"),
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], "REQUEST_NOT_PENDING");
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/friends",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"][0]["id"], idb.to_string());
    assert_eq!(v["items"][0]["online"], false);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/users/search?username=unused_name",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(v["error"]["code"], "USER_NOT_FOUND");

    // ---- direct conversation, REST send, idempotency, history and unread ----
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/conversations",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"].as_array().unwrap().len(), 1);
    assert_eq!(v["items"][0]["id"], conv_id);
    assert_eq!(v["items"][0]["title"], "用户乙");
    assert_eq!(v["items"][0]["can_send"], true);
    assert_eq!(v["items"][0]["unread_count"], 0);
    let c1 = Uuid::new_v4();
    let c2 = Uuid::new_v4();
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        Some(json!({"client_msg_id":c1,"content":"  你好 Coco  "})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "send1 {v}");
    assert_eq!(v["message"]["seq"], 1);
    assert_eq!(v["message"]["content"], "  你好 Coco  ");
    assert_eq!(v["duplicate"], false);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        Some(json!({"client_msg_id":c1,"content":"changed retry"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["duplicate"], true);
    assert_eq!(v["message"]["seq"], 1);
    assert_eq!(v["message"]["content"], "  你好 Coco  ");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&tb),
        Some(json!({"client_msg_id":c2,"content":"reply"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(v["message"]["seq"], 2);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&tc),
        Some(json!({"client_msg_id":Uuid::new_v4(),"content":"intrude"})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        Some(json!({"client_msg_id":Uuid::new_v4(),"content":" \n\t "})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    assert!(v["error"]["fields"]["content"].is_string());
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"].as_array().unwrap().len(), 2);
    assert_eq!(v["items"][0]["seq"], 1);
    assert_eq!(v["items"][1]["seq"], 2);
    assert_eq!(v["has_more"], false);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages?before_seq=2&limit=1"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"][0]["seq"], 1);
    assert_eq!(v["has_more"], false);
    assert_eq!(v["next_before_seq"], 1);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages?after_seq=0&limit=1"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"][0]["seq"], 1);
    assert_eq!(v["has_more"], true);
    assert_eq!(v["next_after_seq"], 1);
    let (s, _) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages?after_seq=0&before_seq=2"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/conversations",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(
        v["items"][0]["unread_count"], 1,
        "A has one unread from B: {v}"
    );
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/conversations",
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(
        v["items"][0]["unread_count"], 1,
        "B has one unread from A: {v}"
    );
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/read"),
        Some(&tb),
        Some(json!({"read_seq":1})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["read_seq"], 1);
    assert_eq!(v["unread_count"], 0);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/read"),
        Some(&tb),
        Some(json!({"read_seq":999})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["read_seq"], 2);
    assert_eq!(v["unread_count"], 0);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/read"),
        Some(&tb),
        Some(json!({"read_seq":0})),
    )
    .await;
    assert_eq!(v["read_seq"], 2, "watermark never decreases");
    let (s, _) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/read"),
        Some(&tb),
        Some(json!({"read_seq":-1})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // ---- unfriend keeps read-only history, blocks new direct sends; refriend reuses conversation ----
    let (s, _) = call(
        &client,
        Method::DELETE,
        base,
        &format!("/api/v1/friends/{idb}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = call(
        &client,
        Method::DELETE,
        base,
        &format!("/api/v1/friends/{idb}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/conversations",
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(v["items"][0]["can_send"], false);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        Some(json!({"client_msg_id":Uuid::new_v4(),"content":"blocked"})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"], "NOT_FRIENDS");
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["items"].as_array().unwrap().len(), 2);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/friend-requests",
        Some(&tb),
        Some(json!({"user_id": ida})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let req2 = v["request"]["id"].as_str().unwrap().to_owned();
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/friend-requests/{req2}/accept"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["conversation_id"], conv_id, "direct conversation reused");

    // ---- group permissions, join/leave/rejoin/transfer ----
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/groups",
        Some(&ta),
        Some(json!({"name":"   ","member_ids":[idb]})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/groups",
        Some(&ta),
        Some(json!({"name":"设计组","member_ids":[]})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        "/api/v1/groups",
        Some(&ta),
        Some(json!({"name":"  设计组  ","member_ids":[idb,idb]})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "group {v}");
    let gid = v["id"].as_str().unwrap().to_owned();
    assert_eq!(v["title"], "设计组");
    assert_eq!(v["owner_id"], ida.to_string());
    assert_eq!(v["members"].as_array().unwrap().len(), 2);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/members"),
        Some(&tb),
        Some(json!({"user_id":idc})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"], "NOT_OWNER");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/members"),
        Some(&ta),
        Some(json!({"user_id":idc})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["members"].as_array().unwrap().len(), 3);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/members"),
        Some(&ta),
        Some(json!({"user_id":idc})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], "ALREADY_MEMBER");
    let cg = Uuid::new_v4();
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/messages"),
        Some(&tc),
        Some(json!({"client_msg_id":cg,"content":"group from C"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED);
    let gseq1 = v["message"]["seq"].as_i64().unwrap();
    assert_eq!(gseq1, 1);
    let (s, v) = call(
        &client,
        Method::DELETE,
        base,
        &format!("/api/v1/conversations/{gid}/members/{idc}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/conversations/{gid}/messages"),
        Some(&tc),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/messages"),
        Some(&tc),
        Some(json!({"client_msg_id":Uuid::new_v4(),"content":"after removal"})),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        "/api/v1/conversations",
        Some(&tc),
        None,
    )
    .await;
    assert!(
        !v["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == gid)
    );
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/members"),
        Some(&ta),
        Some(json!({"user_id":idc})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "rejoin {v}");
    assert_eq!(v["members"].as_array().unwrap().len(), 3);
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/transfer"),
        Some(&ta),
        Some(json!({"new_owner_id":idb})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["owner_id"], idb.to_string());
    let (s, v) = call(
        &client,
        Method::DELETE,
        base,
        &format!("/api/v1/conversations/{gid}/members/{idc}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"], "NOT_OWNER");
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/leave"),
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], "OWNER_MUST_TRANSFER");
    let (s, _) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/leave"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = call(
        &client,
        Method::DELETE,
        base,
        &format!("/api/v1/conversations/{gid}/members/{idc}"),
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{gid}/leave"),
        Some(&tb),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);

    // ---- WebSocket realtime, presence leases, duplicate sends and read receipts ----
    let mut a1 = ws_connect(base, &ta).await;
    let mut a2 = ws_connect(base, &ta).await;
    let mut b1 = ws_connect(base, &tb).await;
    let (s, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/presence?user_ids={ida},{idb},{idc}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["presence"][ida.to_string()], true);
    assert_eq!(v["presence"][idb.to_string()], true);
    assert_eq!(v["presence"][idc.to_string()], false);
    a1.send(WsMessage::Text(
        json!({"type":"ping","nonce":"abc"}).to_string().into(),
    ))
    .await
    .unwrap();
    assert_eq!(ws_expect(&mut a1, "pong").await["nonce"], "abc");
    a1.send(WsMessage::Text(
        json!({"type":"mystery"}).to_string().into(),
    ))
    .await
    .unwrap();
    let err = ws_expect(&mut a1, "error").await;
    assert_eq!(err["code"], "UNKNOWN_MESSAGE_TYPE");

    let rest_cid = Uuid::new_v4();
    let (s, v) = call(
        &client,
        Method::POST,
        base,
        &format!("/api/v1/conversations/{conv_id}/messages"),
        Some(&ta),
        Some(json!({"client_msg_id":rest_cid,"content":"realtime from REST"})),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "REST sent {v}");
    let seq_rest = v["message"]["seq"].as_i64().unwrap();
    for ws in [&mut a1, &mut a2, &mut b1] {
        let ev = ws_expect(ws, "message.created").await;
        assert_eq!(ev["message"]["seq"], seq_rest);
        assert_eq!(ev["message"]["id"], v["message"]["id"]);
    }

    let ws_cid = Uuid::new_v4();
    a1.send(WsMessage::Text(json!({"type":"message.send","conversation_id":conv_id,"client_msg_id":ws_cid,"content":"from websocket"}).to_string().into())).await.unwrap();
    let ack = ws_expect(&mut a1, "message.ack").await;
    assert_eq!(ack["duplicate"], false);
    assert_eq!(ack["client_msg_id"], ws_cid.to_string());
    let seq_ws = ack["message"]["seq"].as_i64().unwrap();
    assert_eq!(seq_ws, seq_rest + 1);
    let msg_id = Uuid::parse_str(ack["message"]["id"].as_str().unwrap()).unwrap();
    for ws in [&mut a2, &mut b1] {
        let ev = ws_expect(ws, "message.created").await;
        assert_eq!(ev["message"]["seq"], seq_ws);
    }
    ws_expect_none(&mut a1, "message.created", 250).await;
    a1.send(WsMessage::Text(json!({"type":"message.send","conversation_id":conv_id,"client_msg_id":ws_cid,"content":"from websocket"}).to_string().into())).await.unwrap();
    let dup = ws_expect(&mut a1, "message.ack").await;
    assert_eq!(dup["duplicate"], true);
    assert_eq!(dup["message"]["seq"], seq_ws);
    ws_expect_none(&mut b1, "message.created", 350).await;
    a1.send(WsMessage::Text(json!({"type":"message.send","conversation_id":conv_id,"client_msg_id":Uuid::new_v4(),"content":"  "}).to_string().into())).await.unwrap();
    let bad = ws_expect(&mut a1, "error").await;
    assert_eq!(bad["code"], "VALIDATION_ERROR");
    a1.send(WsMessage::Text(
        json!({"type":"conversation.read","conversation_id":conv_id,"read_seq":seq_ws})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    for ws in [&mut a1, &mut a2, &mut b1] {
        let ev = ws_expect(ws, "conversation.read").await;
        assert_eq!(ev["user_id"], ida.to_string());
        assert_eq!(ev["read_seq"], seq_ws);
        assert!(ev["unread_count"].is_i64());
    }
    // Multi-connection reference: closing one A socket must not mark A offline.
    drop(a2);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, v) = call(
        &client,
        Method::GET,
        base,
        &format!("/api/v1/presence?user_ids={ida}"),
        Some(&ta),
        None,
    )
    .await;
    assert_eq!(v["presence"][ida.to_string()], true);

    // ---- outbox -> RabbitMQ -> idempotent projection ----
    let mut published = false;
    for _ in 0..100 {
        let row: (String, i32) =
            sqlx::query_as("SELECT status,attempts FROM outbox_events WHERE id=$1")
                .bind(msg_id)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        if row.0 == "published" {
            published = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(published, "outbox event was not published to broker");
    let mut projected = false;
    for _ in 0..100 {
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM message_projections WHERE message_id=$1")
                .bind(msg_id)
                .fetch_one(&app.pool)
                .await
                .unwrap();
        if count == 1 {
            projected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(projected, "consumer did not create projection");
    let raw = serde_json::to_vec(&json!({"event_id":msg_id,"event_type":"message.created","occurred_at":"2026-12-17T00:00:00Z","payload":{"message":ack["message"].clone()}})).unwrap();
    assert_eq!(
        project_delivery(&app.pool, &raw).await.unwrap(),
        ProjectOutcome::Duplicate
    );
    let (processed, projected): (i64, i64) = sqlx::query_as("SELECT (SELECT COUNT(*) FROM processed_events WHERE message_id=$1),(SELECT COUNT(*) FROM message_projections WHERE message_id=$1)").bind(msg_id).fetch_one(&app.pool).await.unwrap();
    assert_eq!(
        (processed, projected),
        (1, 1),
        "duplicate delivery is idempotent"
    );

    drop(a1);
    wait_until(|| async {
        let (_, v) = call(
            &client,
            Method::GET,
            base,
            &format!("/api/v1/presence?user_ids={ida}"),
            Some(&ta),
            None,
        )
        .await;
        v["presence"][ida.to_string()] == false
    })
    .await;
    drop(b1);
    // Invalid pre-auth token receives an error and protocol close code 4001.
    let url = format!("{}/api/v1/ws", base.replacen("http://", "ws://", 1));
    let (mut bad, _) = connect_async(url).await.unwrap();
    bad.send(WsMessage::Text(
        json!({"type":"auth","token":"not-a-valid-jwt"})
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let mut saw_error = false;
    let mut saw_close = false;
    for _ in 0..5 {
        match timeout(Duration::from_secs(3), bad.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
        {
            WsMessage::Text(text) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "error" {
                    assert_eq!(value["code"], "UNAUTHORIZED");
                    saw_error = true;
                }
            }
            WsMessage::Close(Some(frame)) => {
                assert_eq!(
                    frame.code,
                    tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(
                        4001
                    )
                );
                saw_close = true;
                break;
            }
            _ => continue,
        }
    }
    assert!(
        saw_error && saw_close,
        "invalid auth must error then close 4001"
    );
    // Test-generated rows are retained with their conversations for auditability; random usernames avoid collisions.
    let _ = all_users;
}
