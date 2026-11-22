//! RPC calls: the service's counters, and the budget of the request that the current task serves.
//!
//! [`Metered`] holds the RPC client, and the only way to it is [`Metered::spend`]. So no call in
//! this crate runs without its counters, and a request that has spent its budget makes no further
//! call. A task outside [`counted`], such as the start-up read or the follower, has no budget.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use solana_rpc_client::nonblocking::rpc_client::RpcClient;

use crate::ChainError;

tokio::task_local! {
    static REQUEST: Arc<Request>;
}

/// The most RPC calls that one request makes. Past it, every call fails with
/// [`ChainError::BudgetExceeded`] before it reaches the RPC.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RpcBudget {
    calls: u64,
}

impl RpcBudget {
    pub const fn calls(calls: u64) -> Self {
        Self { calls }
    }

    pub const fn limit(self) -> u64 {
        self.calls
    }
}

struct Request {
    budget: RpcBudget,
    spent: AtomicU64,
    calls: Calls,
}

/// What a future returned, and the RPC calls that its task made.
pub struct Counted<T> {
    pub output: T,
    pub calls: RpcCalls,
}

/// Runs `future` within `budget`, and counts the RPC calls that it makes. A fetch that another
/// request started counts for that request only, because this one made no call for it.
pub async fn counted<F: Future>(budget: RpcBudget, future: F) -> Counted<F::Output> {
    let request = Arc::new(Request { budget, spent: AtomicU64::new(0), calls: Calls::default() });
    let output = REQUEST.scope(Arc::clone(&request), future).await;

    Counted { output, calls: request.calls.snapshot() }
}

/// The current request's counters, before its response is serialized.
pub fn request_calls() -> Option<RpcCalls> {
    REQUEST.try_with(|request| request.calls.snapshot()).ok()
}

/// The RPC calls and the cache reads since the start, for the service's metrics.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RpcCalls {
    pub get_multiple_accounts: u64,
    pub simulate_transaction: u64,
    pub get_latest_blockhash: u64,
    pub get_program_accounts: u64,
    pub send_transaction: u64,
    pub get_block_height: u64,
    pub get_signature_statuses: u64,
    pub get_signatures_for_address: u64,
    pub get_transaction: u64,
    /// Accounts that the cache served.
    pub cache_hits: u64,
    /// Accounts that a request fetched, or waited for while another request fetched them.
    pub cache_misses: u64,
    /// Times that the follower's connection ended and started again.
    pub subscription_restarts: u64,
    /// Requests that their budget stopped.
    pub budget_exceeded: u64,
}

/// An RPC method. Each call of one costs one call of a budget.
#[derive(Clone, Copy, Debug)]
pub(crate) enum RpcMethod {
    GetMultipleAccounts,
    SimulateTransaction,
    GetLatestBlockhash,
    GetProgramAccounts,
    SendTransaction,
    GetBlockHeight,
    GetSignatureStatuses,
    GetSignaturesForAddress,
    GetTransaction,
}

/// What the cache did, which costs no call.
#[derive(Clone, Copy, Debug)]
pub(crate) enum CacheEvent {
    Hits,
    Misses,
    SubscriptionRestarts,
}

/// The right to make the calls that [`Metered::spend`] counted. It holds no borrow, so a task that
/// the request starts can take it.
#[must_use]
pub(crate) struct Permit(());

/// The RPC client behind its counters.
pub(crate) struct Metered {
    client: RpcClient,
    calls: Calls,
}

impl Metered {
    pub(crate) fn new(client: RpcClient) -> Self {
        Self { client, calls: Calls::default() }
    }

    /// Counts `calls` calls of `method` for the service and for the current request. Refuses all of
    /// them when they pass the request's budget.
    pub(crate) fn spend(&self, method: RpcMethod, calls: u64) -> Result<Permit, ChainError> {
        let request = REQUEST.try_with(Arc::clone).ok();

        if let Some(request) = &request {
            let spent = request.spent.fetch_add(calls, Ordering::Relaxed).saturating_add(calls);

            if spent > request.budget.limit() {
                self.calls.budget_exceeded.fetch_add(1, Ordering::Relaxed);

                return Err(ChainError::BudgetExceeded { limit: request.budget.limit() });
            }

            request.calls.method(method).fetch_add(calls, Ordering::Relaxed);
        }

        self.calls.method(method).fetch_add(calls, Ordering::Relaxed);

        Ok(Permit(()))
    }

    pub(crate) fn client(&self, _permit: Permit) -> &RpcClient {
        &self.client
    }

    /// Counts a cache event for the service and for the current request.
    pub(crate) fn note(&self, event: CacheEvent, amount: u64) {
        self.calls.event(event).fetch_add(amount, Ordering::Relaxed);

        let _ = REQUEST.try_with(|request| request.calls.event(event).fetch_add(amount, Ordering::Relaxed));
    }

    pub(crate) fn snapshot(&self) -> RpcCalls {
        self.calls.snapshot()
    }
}

#[derive(Default)]
struct Calls {
    get_multiple_accounts: AtomicU64,
    simulate_transaction: AtomicU64,
    get_latest_blockhash: AtomicU64,
    get_program_accounts: AtomicU64,
    send_transaction: AtomicU64,
    get_block_height: AtomicU64,
    get_signature_statuses: AtomicU64,
    get_signatures_for_address: AtomicU64,
    get_transaction: AtomicU64,
    cache_hits: AtomicU64,
    cache_misses: AtomicU64,
    subscription_restarts: AtomicU64,
    budget_exceeded: AtomicU64,
}

impl Calls {
    fn snapshot(&self) -> RpcCalls {
        let read = |counter: &AtomicU64| counter.load(Ordering::Relaxed);

        RpcCalls {
            get_multiple_accounts: read(&self.get_multiple_accounts),
            simulate_transaction: read(&self.simulate_transaction),
            get_latest_blockhash: read(&self.get_latest_blockhash),
            get_program_accounts: read(&self.get_program_accounts),
            send_transaction: read(&self.send_transaction),
            get_block_height: read(&self.get_block_height),
            get_signature_statuses: read(&self.get_signature_statuses),
            get_signatures_for_address: read(&self.get_signatures_for_address),
            get_transaction: read(&self.get_transaction),
            cache_hits: read(&self.cache_hits),
            cache_misses: read(&self.cache_misses),
            subscription_restarts: read(&self.subscription_restarts),
            budget_exceeded: read(&self.budget_exceeded),
        }
    }

    fn method(&self, method: RpcMethod) -> &AtomicU64 {
        match method {
            RpcMethod::GetMultipleAccounts => &self.get_multiple_accounts,
            RpcMethod::SimulateTransaction => &self.simulate_transaction,
            RpcMethod::GetLatestBlockhash => &self.get_latest_blockhash,
            RpcMethod::GetProgramAccounts => &self.get_program_accounts,
            RpcMethod::SendTransaction => &self.send_transaction,
            RpcMethod::GetBlockHeight => &self.get_block_height,
            RpcMethod::GetSignatureStatuses => &self.get_signature_statuses,
            RpcMethod::GetSignaturesForAddress => &self.get_signatures_for_address,
            RpcMethod::GetTransaction => &self.get_transaction,
        }
    }

    fn event(&self, event: CacheEvent) -> &AtomicU64 {
        match event {
            CacheEvent::Hits => &self.cache_hits,
            CacheEvent::Misses => &self.cache_misses,
            CacheEvent::SubscriptionRestarts => &self.subscription_restarts,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metered() -> Metered {
        Metered::new(RpcClient::new_mock("succeeds".to_owned()))
    }

    /// The call past the budget fails before it reaches the RPC, and counts nowhere.
    #[tokio::test]
    async fn a_request_past_its_budget_makes_no_call() {
        let metered = metered();
        let spend = || metered.spend(RpcMethod::GetTransaction, 1).map(drop);

        let counted = counted(RpcBudget::calls(2), async { [spend(), spend(), spend()] }).await;

        assert_eq!(counted.output, [Ok(()), Ok(()), Err(ChainError::BudgetExceeded { limit: 2 })]);
        assert_eq!(counted.calls.get_transaction, 2);
        assert_eq!(metered.snapshot().get_transaction, 2);
        assert_eq!(metered.snapshot().budget_exceeded, 1);
    }

    /// A batch that would pass the budget is refused whole.
    #[tokio::test]
    async fn a_batch_past_the_budget_is_refused_whole() {
        let metered = metered();
        let counted =
            counted(RpcBudget::calls(3), async { metered.spend(RpcMethod::GetMultipleAccounts, 4).map(drop) }).await;

        assert_eq!(counted.output, Err(ChainError::BudgetExceeded { limit: 3 }));
        assert_eq!(metered.snapshot().get_multiple_accounts, 0);
    }

    /// The start-up read and the follower run outside a request, with no budget.
    #[test]
    fn a_task_outside_a_request_has_no_budget() {
        let metered = metered();

        assert!((0..1_000).all(|_| metered.spend(RpcMethod::GetTransaction, 1).is_ok()));
        assert_eq!(metered.snapshot().get_transaction, 1_000);
    }
}
