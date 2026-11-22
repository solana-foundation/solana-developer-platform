use crate::http::middleware::Endpoint;
use crate::{labels, ServiceError, Shared};
use axum::{
    extract::{Path, State},
    routing::get,
    Json,
};
use serde_json::Value;

type Answer = Result<Json<Value>, ServiceError>;

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::lookup("/v1/labels/book/{owner}", "labels", get(labels_book)),
        Endpoint::lookup("/v1/labels/{organization}/{name}", "labels", get(labels_list)),
    ]
}

async fn labels_list(State(service): Shared, Path((organization, name)): Path<(String, String)>) -> Answer {
    labels::list(&service, &organization, &name).await.map(Json)
}

async fn labels_book(State(service): Shared, Path(owner): Path<String>) -> Answer {
    labels::book(&service, &owner).await.map(Json)
}
