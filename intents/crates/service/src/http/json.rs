use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::ServiceError;

pub(crate) struct RpcJson(pub Value);

impl IntoResponse for RpcJson {
    fn into_response(self) -> Response {
        let Some(calls) = sdp_intents_chain::request_calls() else {
            return ServiceError::new(
                axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                "rpcAccounting",
                "the route has no request accounting scope",
            )
            .into_response();
        };

        let mut value = self.0;
        if let Some(object) = value.as_object_mut() {
            object.insert("rpcCalls".to_owned(), calls_json(calls));

            if let Some(progress) = object.shift_remove("progress") {
                object.insert("progress".to_owned(), progress);
            }
        }

        axum::Json(value).into_response()
    }
}

/// The RPC requests that one plan made. The cache's hits and misses count accounts, so only
/// `/metrics` shows them.
fn calls_json(calls: sdp_intents_chain::RpcCalls) -> Value {
    json!({
        "getMultipleAccounts": calls.get_multiple_accounts,
        "simulateTransaction": calls.simulate_transaction,
        "getLatestBlockhash": calls.get_latest_blockhash,
        "getBlockHeight": calls.get_block_height,
        "getSignatureStatuses": calls.get_signature_statuses,
        "getSignaturesForAddress": calls.get_signatures_for_address,
        "getTransaction": calls.get_transaction,
    })
}
