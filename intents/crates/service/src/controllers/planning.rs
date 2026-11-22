use axum::{extract::State, routing::post, Json};
use serde_json::Value;

use crate::http::{middleware::Endpoint, Body, RequestContext, RpcJson};
use crate::{landed, planning, read, ServiceError, Shared};

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::plan("/v1/prepare", "prepare", post(prepare)),
        Endpoint::plan("/v1/verify", "verify", post(verify)),
        Endpoint::read("/v1/read", "read", post(read)),
        Endpoint::lookup("/v1/landed", "landed", post(landed)),
    ]
}

async fn prepare(
    context: RequestContext,
    Body(body): Body<crate::requests::plan::PlanRequest>,
) -> Result<RpcJson, ServiceError> {
    planning::prepare(&context.service, &body, context.tamper).await.map(RpcJson)
}

async fn verify(
    State(service): Shared,
    Body(body): Body<crate::requests::planning::VerifyRequest>,
) -> Result<Json<Value>, ServiceError> {
    planning::verify(&service, &body).await.map(Json)
}

async fn read(
    State(service): Shared,
    Body(body): Body<crate::requests::planning::ReadRequest>,
) -> Result<RpcJson, ServiceError> {
    read::read(&service, &body).await.map(RpcJson)
}

async fn landed(
    State(service): Shared,
    Body(body): Body<crate::requests::planning::LandedRequest>,
) -> Result<RpcJson, ServiceError> {
    landed::landed_route(&service, &body).await.map(RpcJson)
}
