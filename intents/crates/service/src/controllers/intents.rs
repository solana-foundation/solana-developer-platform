use crate::requests::intents::{ContinueRequest, StartRequest};
use axum::routing::post;

use crate::http::{middleware::Endpoint, Body, RequestContext, RpcJson};
use crate::{intents, ServiceError};

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::plan("/v1/intents", "start", post(start)),
        Endpoint::plan("/v1/intents/continue", "continue", post(resume)),
    ]
}

async fn start(context: RequestContext, Body(body): Body<StartRequest>) -> Result<RpcJson, ServiceError> {
    intents::start(&context.service, body, context.tamper).await.map(RpcJson)
}

async fn resume(context: RequestContext, Body(body): Body<ContinueRequest>) -> Result<RpcJson, ServiceError> {
    intents::resume(&context.service, body, context.tamper).await.map(RpcJson)
}
