//! The landed transactions that name an account. The cache does not hold them: a caller that reads
//! one often keeps what it found.

use base64::Engine as _;
use serde_json::{json, Value};
use solana_rpc_client_api::request::RpcRequest;

use sdp_intents_spec::Address;

use crate::calls::Counter;
use crate::{CachedRpc, ChainError};

/// The most signatures that one `getSignaturesForAddress` call returns.
const SIGNATURES_PAGE: usize = 1000;
/// The most pages that one search after a bound reads, so that a busy address costs at most this many
/// calls. A search that stops here is incomplete.
const MAX_SEARCH_PAGES: usize = 10;

/// Where a search of an address's history stops: the transaction of a landed step, or an earlier
/// search's newest signature, whichever it meets first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchBound {
    pub signature: String,
    pub slot: u64,
    /// The newest signature that an earlier search read, which it found nothing in.
    pub searched: Option<String>,
}

/// The successful transactions that name an address after a bound, oldest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub signatures: Vec<String>,
    /// The search reached the bound. Otherwise the RPC's history or the page limit ended first, and an
    /// older transaction can still hold what the caller looks for.
    pub complete: bool,
}

impl CachedRpc {
    /// The `count` oldest transactions that name `address` and succeeded, at `confirmed`, oldest
    /// first. For an account that a transaction created, that transaction is usually the first.
    /// Each page of 1,000 signatures is one call.
    pub async fn oldest_signatures(&self, address: &Address, count: usize) -> Result<Vec<String>, ChainError> {
        let mut oldest: Vec<String> = Vec::new();
        let mut before: Option<String> = None;

        loop {
            let config = json!({ "limit": SIGNATURES_PAGE, "before": before, "commitment": "confirmed" });
            self.inner.calls.count(Counter::GetSignaturesForAddress);
            let page: Vec<Value> = self
                .inner
                .rpc
                .send(RpcRequest::GetSignaturesForAddress, json!([bs58::encode(address.0).into_string(), config]))
                .await?;
            let signature = |entry: &Value| entry.get("signature").and_then(Value::as_str).map(str::to_owned);

            before = page.last().and_then(signature);
            let succeeded = page.iter().rev().filter(|entry| entry.get("err").is_none_or(Value::is_null));
            oldest = succeeded.filter_map(signature).chain(oldest).take(count).collect();

            if page.len() < SIGNATURES_PAGE || before.is_none() {
                return Ok(oldest);
            }
        }
    }

    /// The successful transactions that name `address` after `bound`, oldest first. The search reads
    /// back from the newest, and stops at the bound's signature, at an earlier search's newest
    /// signature, or at a transaction before the bound's slot. A transaction in the bound's slot that
    /// does not name `address` leaves the search to stop at the slot.
    pub async fn signatures_after(&self, address: &Address, bound: &SearchBound) -> Result<Found, ChainError> {
        let mut newest_first: Vec<String> = Vec::new();
        let mut before: Option<String> = None;

        for _ in 0..MAX_SEARCH_PAGES {
            let config = json!({ "limit": SIGNATURES_PAGE, "before": before, "commitment": "confirmed" });
            self.inner.calls.count(Counter::GetSignaturesForAddress);
            let page: Vec<Value> = self
                .inner
                .rpc
                .send(RpcRequest::GetSignaturesForAddress, json!([bs58::encode(address.0).into_string(), config]))
                .await?;

            for entry in &page {
                let signature = entry.get("signature").and_then(Value::as_str).unwrap_or_default();
                let slot = entry.get("slot").and_then(Value::as_u64).unwrap_or_default();
                let reached = signature == bound.signature || bound.searched.as_deref() == Some(signature);

                if reached || slot < bound.slot {
                    newest_first.reverse();

                    return Ok(Found { signatures: newest_first, complete: true });
                }

                if entry.get("err").is_none_or(Value::is_null) {
                    newest_first.push(signature.to_owned());
                }
            }

            before = page.last().and_then(|entry| entry.get("signature")).and_then(Value::as_str).map(str::to_owned);

            if page.len() < SIGNATURES_PAGE || before.is_none() {
                break;
            }
        }

        newest_first.reverse();

        Ok(Found { signatures: newest_first, complete: false })
    }

    /// A landed transaction with its status meta: `getTransaction` with the transaction in base64.
    /// `None` when the cluster does not hold it yet, or no longer.
    pub async fn landed_with_meta(&self, signature: &str) -> Result<Option<Value>, ChainError> {
        let config = json!({ "encoding": "base64", "maxSupportedTransactionVersion": 1, "commitment": "confirmed" });
        self.inner.calls.count(Counter::GetTransaction);
        let landed: Value = self.inner.rpc.send(RpcRequest::GetTransaction, json!([signature, config])).await?;

        Ok((!landed.is_null()).then_some(landed))
    }

    /// A landed transaction in wire form, of any version, or `None` when the cluster does not hold it.
    pub async fn landed_transaction(&self, signature: &str) -> Result<Option<Vec<u8>>, ChainError> {
        let config = json!({ "encoding": "base64", "maxSupportedTransactionVersion": 1, "commitment": "confirmed" });
        self.inner.calls.count(Counter::GetTransaction);
        let landed: Value = self.inner.rpc.send(RpcRequest::GetTransaction, json!([signature, config])).await?;

        if landed.is_null() {
            return Ok(None);
        }

        let encoded = landed
            .pointer("/transaction/0")
            .and_then(Value::as_str)
            .ok_or_else(|| ChainError::Decode("the transaction is not base64".to_owned()))?;

        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map(Some)
            .map_err(|error| ChainError::Decode(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use solana_rpc_client::mock_sender::MocksMap;
    use solana_rpc_client::nonblocking::rpc_client::RpcClient;

    use super::*;
    use crate::{SimulateIn, DEFAULT_MAX_AGE};

    fn rpc(mocks: MocksMap) -> CachedRpc {
        let client = RpcClient::new_mock_with_mocks_map("fails", mocks);

        CachedRpc::with_client(client, "ws://unused", DEFAULT_MAX_AGE, SimulateIn::Rpc)
    }

    #[tokio::test]
    async fn the_oldest_signatures_skip_a_failed_transaction() {
        let page = json!([
            { "signature": "newest", "err": null },
            { "signature": "creation", "err": null },
            { "signature": "failed", "err": { "InstructionError": [0, "Custom"] } },
        ]);
        let rpc = rpc([(RpcRequest::GetSignaturesForAddress, page)].into_iter().collect());

        assert_eq!(rpc.oldest_signatures(&Address([1; 32]), 2).await.unwrap(), ["creation", "newest"]);
        assert_eq!(rpc.calls().get_signatures_for_address, 1);
    }

    fn bound() -> SearchBound {
        SearchBound { signature: "step".to_owned(), slot: 10, searched: None }
    }

    #[tokio::test]
    async fn a_search_stops_at_its_bound_and_skips_a_failed_transaction() {
        let page = json!([
            { "signature": "newest", "slot": 14, "err": null },
            { "signature": "failed", "slot": 13, "err": { "InstructionError": [0, "Custom"] } },
            { "signature": "settled", "slot": 12, "err": null },
            { "signature": "step", "slot": 10, "err": null },
            { "signature": "older", "slot": 9, "err": null },
        ]);
        let rpc = rpc([(RpcRequest::GetSignaturesForAddress, page)].into_iter().collect());
        let found = rpc.signatures_after(&Address([1; 32]), &bound()).await.unwrap();

        assert_eq!(found, Found { signatures: vec!["settled".to_owned(), "newest".to_owned()], complete: true });
    }

    /// A history that ends before the bound leaves the search incomplete, so that an older event is
    /// not taken as missing.
    #[tokio::test]
    async fn a_history_that_ends_first_is_incomplete() {
        let page = json!([{ "signature": "newest", "slot": 14, "err": null }]);
        let rpc = rpc([(RpcRequest::GetSignaturesForAddress, page)].into_iter().collect());
        let found = rpc.signatures_after(&Address([1; 32]), &bound()).await.unwrap();

        assert_eq!(found, Found { signatures: vec!["newest".to_owned()], complete: false });
    }

    #[tokio::test]
    async fn reads_a_landed_transaction_in_wire_form() {
        let landed = json!({ "slot": 1, "transaction": ["AQID", "base64"], "meta": null });
        let rpc = rpc([(RpcRequest::GetTransaction, landed)].into_iter().collect());

        assert_eq!(rpc.landed_transaction("signature").await.unwrap(), Some(vec![1, 2, 3]));
        assert_eq!(rpc.calls().get_transaction, 1);
    }
}
