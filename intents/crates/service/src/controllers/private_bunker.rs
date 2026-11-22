use axum::{
    extract::{Path, State},
    response::Response,
    routing::{get, post},
    Json,
};
use serde_json::Value;

use crate::http::{middleware::Endpoint, Body};
use crate::requests::private_bunker::{Owner, PrepareRequest, RegisterRequest, TransactionRequest};
use crate::{private_bunker, ServiceError, Shared};

type Answer = Result<Json<Value>, ServiceError>;

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::local("/v1/bunker/private/{owner}", "private_bunker", get(of)),
        Endpoint::local("/v1/bunker/private/notes", "private_notes", post(notes)),
        Endpoint::local("/v1/bunker/private/register", "private_register", post(register)),
        Endpoint::local("/v1/bunker/private/prepare", "private_prepare", post(prepare)),
        Endpoint::lookup("/v1/bunker/private/transaction", "private_transaction", post(transaction)),
        Endpoint::file("/v1/bunker/private/circuits/{circuit}/{file}", get(circuit_file)),
    ]
}

async fn of(Path(owner): Path<String>) -> Answer {
    private_bunker::of(&owner).await.map(Json)
}

async fn notes(State(service): Shared, Body(body): Body<Owner>) -> Answer {
    private_bunker::notes(&service, &body).await.map(Json)
}

async fn register(State(service): Shared, Body(body): Body<RegisterRequest>) -> Answer {
    private_bunker::register(&service, &body).await.map(Json)
}

async fn prepare(State(service): Shared, Body(body): Body<PrepareRequest>) -> Answer {
    private_bunker::prepare(&service, body).await.map(Json)
}

async fn transaction(State(service): Shared, Body(body): Body<TransactionRequest>) -> Answer {
    private_bunker::transaction(&service, &body).await.map(Json)
}

async fn circuit_file(State(service): Shared, Path((circuit, file)): Path<(String, String)>) -> Response {
    private_bunker::circuit_file(&service, &circuit, &file).await
}
