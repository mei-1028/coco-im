use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct HubEvent {
    pub recipients: Vec<Uuid>,
    pub exclude: Option<Uuid>,
    pub payload: Value,
}

impl HubEvent {
    pub fn new(recipients: Vec<Uuid>, exclude: Option<Uuid>, payload: Value) -> Self {
        Self {
            recipients,
            exclude,
            payload,
        }
    }
}
