//! The landed transactions that name an account. The cache does not hold them: a caller that reads
//! one often keeps what it found.

use base64::Engine as _;
use serde_json::{json, Value};
use solana_commitment_config::CommitmentConfig;
use solana_rpc_client_api::request::RpcRequest;
use solana_signature::Signature;

use sdp_intents_spec::Address;

use crate::calls::RpcMethod;
use crate::{CachedRpc, ChainError};

/// The most signatures that one `getSignaturesForAddress` call returns.
const SIGNATURES_PAGE: usize = 1000;

/// How much of an address's history one search reads. A search that stops at a limit is
/// incomplete, and says so.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchLimit {
    /// The `getSignaturesForAddress` calls, of 1,000 signatures each.
    pub pages: u8,
    /// The signatures that the search returns, each of which its caller reads with one more call.
    pub signatures: u16,
}

/// A transaction that the cluster holds at `confirmed`, as [`CachedRpc::confirmed`] read it. Only
/// that read makes one, so a search bound is a fact of the chain and never a caller's claim.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Confirmed {
    signature: Signature,
    slot: u64,
    succeeded: bool,
}

impl Confirmed {
    pub fn signature(&self) -> &Signature {
        &self.signature
    }

    pub fn slot(&self) -> u64 {
        self.slot
    }

    pub fn succeeded(&self) -> bool {
        self.succeeded
    }
}

/// Where a search of an address's history stops: the transaction of a landed step, or an earlier
/// search's newest signature, whichever it meets first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchBound {
    signature: String,
    slot: u64,
    searched: Option<String>,
}

impl SearchBound {
    /// `searched` is the newest signature that an earlier search read, which it found nothing in.
    pub fn after(landed: &Confirmed, searched: Option<String>) -> Self {
        Self { signature: landed.signature.to_string(), slot: landed.slot, searched }
    }

    pub fn searched(&self) -> Option<&str> {
        self.searched.as_deref()
    }
}

/// The successful transactions that name an address after a bound, oldest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub signatures: Vec<String>,
    /// The search reached the bound, and returns every signature after it. Otherwise the RPC's
    /// history or a limit ended first, and an older transaction can still hold what the caller
    /// looks for.
    pub complete: bool,
}

impl CachedRpc {
    /// For each signature, the cluster's record of it at `confirmed`, or `None` when the cluster does
    /// not hold it. The lookup searches the cluster's history, so an old transaction is not mistaken
    /// for one that never landed.
    pub async fn confirmed(&self, signatures: &[Signature]) -> Result<Vec<Option<Confirmed>>, ChainError> {
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetSignatureStatuses, 1)?);
        let statuses = client.get_signature_statuses_with_history(signatures).await?.value;

        Ok(signatures
            .iter()
            .zip(statuses)
            .map(|(signature, status)| {
                status.filter(|status| status.satisfies_commitment(CommitmentConfig::confirmed())).map(|status| {
                    Confirmed { signature: *signature, slot: status.slot, succeeded: status.err.is_none() }
                })
            })
            .collect())
    }

    /// The `limit.signatures` oldest transactions that name `address` and succeeded, at
    /// `confirmed`, oldest first. For an account that a transaction created, that transaction is
    /// usually the first. The search is incomplete when the history has more pages than the limit.
    pub async fn oldest_signatures(&self, address: &Address, limit: SearchLimit) -> Result<Found, ChainError> {
        let count = usize::from(limit.signatures);
        let mut oldest: Vec<String> = Vec::new();
        let mut before: Option<String> = None;

        for _ in 0..limit.pages {
            let page = self.signature_page(address, before.as_deref()).await?;
            let signature = |entry: &Value| entry.get("signature").and_then(Value::as_str).map(str::to_owned);

            before = page.last().and_then(signature);
            let succeeded = page.iter().rev().filter(|entry| entry.get("err").is_none_or(Value::is_null));
            oldest = succeeded.filter_map(signature).chain(oldest).take(count).collect();

            if page.len() < SIGNATURES_PAGE || before.is_none() {
                return Ok(Found { signatures: oldest, complete: true });
            }
        }

        Ok(Found { signatures: oldest, complete: false })
    }

    /// The successful transactions that name `address` after `bound`, oldest first, at most
    /// `limit.signatures` of them. The search reads back from the newest, and stops at the bound's
    /// signature, at an earlier search's newest signature, or at a transaction before the bound's
    /// slot. A transaction in the bound's slot that does not name `address` leaves the search to
    /// stop at the slot.
    pub async fn signatures_after(
        &self,
        address: &Address,
        bound: &SearchBound,
        limit: SearchLimit,
    ) -> Result<Found, ChainError> {
        let mut newest_first: Vec<String> = Vec::new();
        let mut before: Option<String> = None;
        let mut reached = false;

        for _ in 0..limit.pages {
            let page = self.signature_page(address, before.as_deref()).await?;

            for entry in &page {
                let signature = entry.get("signature").and_then(Value::as_str).unwrap_or_default();
                let slot = entry.get("slot").and_then(Value::as_u64).unwrap_or_default();

                if signature == bound.signature || bound.searched() == Some(signature) || slot < bound.slot {
                    reached = true;
                    break;
                }

                if entry.get("err").is_none_or(Value::is_null) {
                    newest_first.push(signature.to_owned());
                }
            }

            before = page.last().and_then(|entry| entry.get("signature")).and_then(Value::as_str).map(str::to_owned);

            if reached || page.len() < SIGNATURES_PAGE || before.is_none() {
                break;
            }
        }

        let kept = usize::from(limit.signatures);
        let complete = reached && newest_first.len() <= kept;
        let signatures = newest_first.into_iter().rev().take(kept).collect();

        Ok(Found { signatures, complete })
    }

    async fn signature_page(&self, address: &Address, before: Option<&str>) -> Result<Vec<Value>, ChainError> {
        let config = json!({ "limit": SIGNATURES_PAGE, "before": before, "commitment": "confirmed" });
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetSignaturesForAddress, 1)?);

        Ok(client
            .send(RpcRequest::GetSignaturesForAddress, json!([bs58::encode(address.0).into_string(), config]))
            .await?)
    }

    /// A landed transaction with its status meta: `getTransaction` with the transaction in base64.
    /// `None` when the cluster does not hold it yet, or no longer.
    pub async fn landed_with_meta(&self, signature: &str) -> Result<Option<Value>, ChainError> {
        let config = json!({ "encoding": "base64", "maxSupportedTransactionVersion": 1, "commitment": "confirmed" });
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetTransaction, 1)?);
        let landed: Value = client.send(RpcRequest::GetTransaction, json!([signature, config])).await?;

        Ok((!landed.is_null()).then_some(landed))
    }

    /// A landed transaction in wire form, of any version, or `None` when the cluster does not hold it.
    pub async fn landed_transaction(&self, signature: &str) -> Result<Option<Vec<u8>>, ChainError> {
        let Some(landed) = self.landed_with_meta(signature).await? else { return Ok(None) };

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

        let found = rpc.oldest_signatures(&Address([1; 32]), LIMIT).await.unwrap();

        assert_eq!(found, Found { signatures: vec!["creation".to_owned(), "newest".to_owned()], complete: true });
        assert_eq!(rpc.calls().get_signatures_for_address, 1);
    }

    const LIMIT: SearchLimit = SearchLimit { pages: 3, signatures: 2 };

    /// Full pages of `count` successful transactions, newest first, from slot `count` down.
    fn full_pages(count: usize) -> MocksMap {
        let entries: Vec<Value> = (0..count)
            .rev()
            .map(|slot| json!({ "signature": format!("s{slot}"), "slot": slot.saturating_add(100), "err": null }))
            .collect();

        entries.chunks(SIGNATURES_PAGE).map(|page| (RpcRequest::GetSignaturesForAddress, json!(page))).collect()
    }

    /// A history of 20 pages costs the limit's 3 calls, and the search says that it is incomplete.
    #[tokio::test]
    async fn the_oldest_signatures_stop_at_the_page_limit() {
        let rpc = rpc(full_pages(20 * SIGNATURES_PAGE));
        let found = rpc.oldest_signatures(&Address([1; 32]), LIMIT).await.unwrap();

        assert!(!found.complete);
        assert_eq!(rpc.calls().get_signatures_for_address, 3);
    }

    /// A busy address costs the page limit, and returns at most the limit's signatures, the oldest
    /// after the bound first.
    #[tokio::test]
    async fn a_search_returns_at_most_its_limit_of_signatures() {
        let rpc = rpc(full_pages(20 * SIGNATURES_PAGE));
        let found = rpc.signatures_after(&Address([1; 32]), &bound(), LIMIT).await.unwrap();

        assert_eq!(rpc.calls().get_signatures_for_address, 3);
        assert_eq!(found.signatures, ["s17000", "s17001"]);
        assert!(!found.complete);
    }

    const SEARCH: SearchLimit = SearchLimit { pages: 10, signatures: 50 };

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
        let found = rpc.signatures_after(&Address([1; 32]), &bound(), SEARCH).await.unwrap();

        assert_eq!(found, Found { signatures: vec!["settled".to_owned(), "newest".to_owned()], complete: true });
    }

    /// A history that ends before the bound leaves the search incomplete, so that an older event is
    /// not taken as missing.
    #[tokio::test]
    async fn a_history_that_ends_first_is_incomplete() {
        let page = json!([{ "signature": "newest", "slot": 14, "err": null }]);
        let rpc = rpc([(RpcRequest::GetSignaturesForAddress, page)].into_iter().collect());
        let found = rpc.signatures_after(&Address([1; 32]), &bound(), SEARCH).await.unwrap();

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
