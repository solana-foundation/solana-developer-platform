//! The accounts that the cache holds, and the fetches in flight. A request that needs an account
//! another request is fetching waits for that fetch, so concurrent requests make one call.
//!
//! Each fetch runs on its own task. A request that goes away while it waits only stops waiting, and
//! the fetch still stores its answer and leaves `pending`. The requester spends the fetch's calls
//! from its budget before the task starts.

use std::collections::HashMap;
use std::sync::{Arc, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use futures_util::future::{self, BoxFuture, FutureExt as _, Shared};
use solana_commitment_config::CommitmentConfig;

use sdp_intents_client::rpc;
use sdp_intents_planner::Account;
use sdp_intents_spec::Address;

use crate::calls::{CacheEvent, Permit, RpcMethod};
use crate::entries::{Entries, Observed};
use crate::follows::{FollowLimits, Follows};
use crate::{CachedRpc, ChainError, Inner};

/// `getMultipleAccounts` takes at most 100 addresses.
const MAX_ACCOUNTS_PER_FETCH: usize = 100;

/// How old a cached account may be.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Freshness {
    /// Under a live subscription, or read within `max_age`.
    Live,
    /// Any cached copy of an account that exists. A registry version account never changes while it
    /// exists, and the caller reads the live index that lists it first.
    Published,
}

/// The bounds of the cache's shared state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CacheLimits {
    /// The bytes of the accounts that the cache holds, beyond the ones that the follower keeps.
    pub entry_bytes: usize,
    pub follows: FollowLimits,
    /// The bytes that the simulator writes into LiteSVM before it starts a new one.
    pub simulator_bytes: usize,
}

impl CacheLimits {
    pub const DEFAULT: Self =
        Self { entry_bytes: 256 * 1024 * 1024, follows: FollowLimits::DEFAULT, simulator_bytes: 512 * 1024 * 1024 };
}

/// What the cache holds now, for the service's metrics and for tests of its bounds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Footprint {
    pub entries: usize,
    pub entry_bytes: usize,
    pub pending: usize,
    pub follows: crate::FollowFootprint,
}

type Fetch = Shared<BoxFuture<'static, Result<Arc<Vec<Option<Account>>>, ChainError>>>;

/// The fetch that loads one address, and the address's position in it.
#[derive(Clone)]
struct Pending {
    fetch: Fetch,
    position: usize,
}

enum Source {
    Cached(Option<Account>),
    Pending(Pending),
    /// The position in the fetch that this request starts.
    New(usize),
}

pub(crate) struct State {
    entries: Entries,
    pending: HashMap<Address, Pending>,
    pub(crate) follows: Follows,
}

/// The answer of one `getMultipleAccounts` call or more. `slot` is the lowest context slot.
pub(crate) struct Fetched {
    pub(crate) slot: u64,
    pub(crate) read_at: Instant,
    pub(crate) accounts: Vec<Option<Account>>,
}

impl State {
    pub(crate) fn new(limits: &CacheLimits) -> Self {
        Self {
            entries: Entries::new(limits.entry_bytes),
            pending: HashMap::new(),
            follows: Follows::new(limits.follows),
        }
    }

    /// A subscription keeps an account that exists fresh. An absent account is fresh only within
    /// `max_age`, because the notification of its creation can arrive after the transaction lands.
    fn cached(&mut self, address: &Address, freshness: Freshness, max_age: Duration) -> Option<Option<Account>> {
        let covered = self.follows.covers(address);
        let entry = self.entries.read(address)?;
        let fresh = match freshness {
            Freshness::Live => covered && entry.account.is_some() || entry.read_at.elapsed() < max_age,
            Freshness::Published => entry.account.is_some(),
        };

        fresh.then(|| entry.account.clone())
    }

    /// A late fetch cannot replace a higher slot or a later read from the same slot.
    pub(crate) fn store(&mut self, address: Address, observed: Observed) {
        if self.entries.read(&address).is_some_and(|stored| {
            stored.slot > observed.slot || stored.slot == observed.slot && stored.read_at > observed.read_at
        }) {
            return;
        }

        self.entries.insert(address, observed, &self.follows);
    }

    pub(crate) fn store_fetched(&mut self, addresses: &[Address], fetched: &Fetched) {
        for (address, account) in addresses.iter().zip(&fetched.accounts) {
            let observed = Observed { account: account.clone(), slot: fetched.slot, read_at: fetched.read_at };
            self.store(*address, observed);
        }
    }

    pub(crate) fn footprint(&self) -> Footprint {
        Footprint {
            entries: self.entries.len(),
            entry_bytes: self.entries.bytes(),
            pending: self.pending.len(),
            follows: self.follows.footprint(),
        }
    }
}

impl CachedRpc {
    /// A confirmed write can create an account that the cache still records as absent.
    pub async fn accounts_after_write(&self, addresses: &[Address]) -> Result<Vec<Option<Account>>, ChainError> {
        let fetched = self.inner.fetch_unbudgeted(addresses).await?;
        self.inner.state().store_fetched(addresses, &fetched);

        Ok(fetched.accounts)
    }

    /// Each account at `addresses`, in order. `None` is an account that does not exist.
    pub async fn accounts(
        &self,
        addresses: &[Address],
        freshness: Freshness,
    ) -> Result<Vec<Option<Account>>, ChainError> {
        let mut accounts = Vec::with_capacity(addresses.len());

        for source in self.sources(addresses, freshness)? {
            let account = match source {
                Source::Cached(account) => account,
                Source::Pending(pending) => {
                    let fetched = pending.fetch.await?;

                    fetched.get(pending.position).cloned().ok_or_else(short_answer)?
                }
                Source::New(_) => return Err(short_answer()),
            };

            accounts.push(account);
        }

        Ok(accounts)
    }

    /// What the cache holds now.
    pub fn footprint(&self) -> Footprint {
        self.inner.state().footprint()
    }

    /// Where each account comes from. The addresses that the cache does not hold and no fetch loads
    /// go in one new fetch, which every later request for them shares.
    fn sources(&self, addresses: &[Address], freshness: Freshness) -> Result<Vec<Source>, ChainError> {
        let mut state = self.inner.state();
        let mut missing: Vec<Address> = Vec::new();

        let sources: Vec<Source> = addresses
            .iter()
            .map(|address| {
                if let Some(account) = state.cached(address, freshness, self.inner.max_age) {
                    return Source::Cached(account);
                }

                if let Some(pending) = state.pending.get(address) {
                    return Source::Pending(pending.clone());
                }

                let position = missing.iter().position(|known| known == address).unwrap_or_else(|| {
                    missing.push(*address);
                    missing.len().saturating_sub(1)
                });

                Source::New(position)
            })
            .collect();

        let hits = sources.iter().filter(|source| matches!(source, Source::Cached(_))).count();
        self.inner.rpc.note(CacheEvent::Hits, count(hits));
        self.inner.rpc.note(CacheEvent::Misses, count(sources.len().saturating_sub(hits)));

        if missing.is_empty() {
            return Ok(sources);
        }

        let calls = count(missing.len().div_ceil(MAX_ACCOUNTS_PER_FETCH));
        let permit = self.inner.rpc.spend(RpcMethod::GetMultipleAccounts, calls)?;
        let fetch = start_fetch(Arc::clone(&self.inner), permit, missing.clone());
        let pending = |position| Pending { fetch: fetch.clone(), position };

        state.pending.extend(missing.iter().enumerate().map(|(position, address)| (*address, pending(position))));

        Ok(sources
            .into_iter()
            .map(|source| match source {
                Source::New(position) => Source::Pending(pending(position)),
                known @ (Source::Cached(_) | Source::Pending(_)) => known,
            })
            .collect())
    }
}

impl Inner {
    pub(crate) fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One `getMultipleAccounts` call for each 100 addresses, all at once, on the calls that
    /// `permit` counted.
    pub(crate) async fn fetch(&self, permit: Permit, addresses: &[Address]) -> Result<Fetched, ChainError> {
        let client = self.rpc.client(permit);
        let read_at = Instant::now();
        let calls = addresses.chunks(MAX_ACCOUNTS_PER_FETCH).map(|chunk| {
            let keys: Vec<solana_address::Address> = chunk.iter().copied().map(rpc::solana_address).collect();

            async move { client.get_multiple_accounts_with_commitment(&keys, CommitmentConfig::processed()).await }
        });
        let responses = future::try_join_all(calls).await?;

        let slot = responses.iter().map(|response| response.context.slot).min().unwrap_or_default();
        let accounts = responses
            .into_iter()
            .flat_map(|response| response.value)
            .map(|account| {
                account.map(|account| Account {
                    owner: Address(account.owner.to_bytes()),
                    lamports: account.lamports,
                    data: account.data,
                })
            })
            .collect();

        Ok(Fetched { slot, read_at, accounts })
    }

    /// `addresses`, fetched outside any request, as the follower reads them.
    pub(crate) async fn fetch_unbudgeted(&self, addresses: &[Address]) -> Result<Fetched, ChainError> {
        let calls = count(addresses.len().div_ceil(MAX_ACCOUNTS_PER_FETCH));

        self.fetch(self.rpc.spend(RpcMethod::GetMultipleAccounts, calls)?, addresses).await
    }
}

/// The only constructor of a fetch in `pending`. The fetch runs on a task that the cache owns, so
/// it ends, and leaves `pending`, whether or not a requester still waits.
#[allow(clippy::disallowed_methods, reason = "this is the one owner of a shared fetch")]
fn start_fetch(inner: Arc<Inner>, permit: Permit, addresses: Vec<Address>) -> Fetch {
    let task = tokio::spawn(fetch_and_store(inner, permit, addresses));

    async move { task.await.map_err(|error| ChainError::Rpc(format!("the fetch task failed: {error}")))? }
        .boxed()
        .shared()
}

/// The shared fetch. It stores what it fetched, and nothing when it fails.
async fn fetch_and_store(
    inner: Arc<Inner>,
    permit: Permit,
    addresses: Vec<Address>,
) -> Result<Arc<Vec<Option<Account>>>, ChainError> {
    let fetched = inner.fetch(permit, &addresses).await;
    let mut state = inner.state();

    addresses.iter().for_each(|address| {
        state.pending.remove(address);
    });

    let fetched = fetched?;
    state.store_fetched(&addresses, &fetched);

    Ok(Arc::new(fetched.accounts))
}

fn short_answer() -> ChainError {
    ChainError::Decode("getMultipleAccounts returned fewer accounts than it was asked for".to_owned())
}

pub(crate) fn count(items: usize) -> u64 {
    u64::try_from(items).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use solana_rpc_client::mock_sender::MocksMap;
    use solana_rpc_client::nonblocking::rpc_client::RpcClient;
    use solana_rpc_client_api::request::RpcRequest;

    use super::*;
    use crate::{RpcBudget, SimulateIn};

    const OWNER: &str = "11111111111111111111111111111111";

    fn answer(accounts: usize) -> serde_json::Value {
        let account = json!({ "lamports": 7, "data": ["AQI=", "base64"], "owner": OWNER, "executable": false, "rentEpoch": 0, "space": 2 });

        json!({ "context": { "slot": 5 }, "value": vec![account; accounts] })
    }

    /// An RPC that answers `answers` calls of `getMultipleAccounts`, each with one account. It
    /// answers every later call with `null`, which does not decode.
    fn rpc(answers: usize, max_age: Duration) -> CachedRpc {
        let mocks: MocksMap = (0..answers).map(|_| (RpcRequest::GetMultipleAccounts, answer(1))).collect();

        CachedRpc::with_client(
            RpcClient::new_mock_with_mocks_map("fails", mocks),
            "ws://unused",
            max_age,
            SimulateIn::Rpc,
        )
    }

    #[tokio::test]
    async fn a_confirmed_creation_replaces_cached_absence_and_refuses_a_late_old_read() {
        let rpc = rpc(1, Duration::from_secs(60));
        let address = Address([1; 32]);
        let absent = Observed { account: None, slot: 5, read_at: Instant::now() };
        rpc.inner.state().store(address, absent.clone());
        assert_eq!(rpc.accounts(&[address], Freshness::Live).await.unwrap(), vec![None]);
        assert_eq!(rpc.calls().get_multiple_accounts, 0);

        let refreshed = rpc.accounts_after_write(&[address]).await.unwrap();
        assert!(refreshed.first().unwrap().is_some());
        rpc.inner.state().store(address, absent);
        assert_eq!(rpc.accounts(&[address], Freshness::Live).await.unwrap(), refreshed);
        assert_eq!(rpc.calls().get_multiple_accounts, 1);
    }

    /// The mock answers at once, so the test starts the second request before it awaits the first.
    #[tokio::test]
    async fn concurrent_requests_share_one_fetch() {
        let rpc = rpc(1, Duration::from_secs(60));
        let address = [Address([1; 32])];

        let first = rpc.sources(&address, Freshness::Live).unwrap();
        let second = rpc.sources(&address, Freshness::Live).unwrap();
        let [Source::Pending(first), Source::Pending(second)] = [first, second].map(|mut sources| sources.remove(0))
        else {
            panic!("the requests do not wait for a fetch");
        };

        assert_eq!(first.fetch.await.unwrap(), second.fetch.await.unwrap());
        let cached = rpc.accounts(&address, Freshness::Live).await.unwrap();

        assert_eq!(cached.first().cloned().flatten().map(|account| account.data), Some(vec![1, 2]));
        assert_eq!(rpc.calls().get_multiple_accounts, 1);
        assert_eq!((rpc.calls().cache_hits, rpc.calls().cache_misses), (1, 2));
    }

    /// A live read fetches again after `max_age`. A published read keeps the copy.
    #[tokio::test]
    async fn a_live_read_expires_and_a_published_read_does_not() {
        let rpc = rpc(2, Duration::ZERO);
        let address = [Address([1; 32])];

        rpc.accounts(&address, Freshness::Live).await.unwrap();
        rpc.accounts(&address, Freshness::Published).await.unwrap();
        assert_eq!(rpc.calls().get_multiple_accounts, 1);

        rpc.accounts(&address, Freshness::Live).await.unwrap();
        assert_eq!(rpc.calls().get_multiple_accounts, 2);
    }

    /// A counted request counts its own fetch, and not the fetch of a request outside it.
    #[tokio::test]
    async fn a_request_counts_only_its_own_calls() {
        let rpc = rpc(2, Duration::ZERO);

        rpc.accounts(&[Address([1; 32])], Freshness::Live).await.unwrap();
        let counted = crate::counted(RpcBudget::calls(10), rpc.accounts(&[Address([2; 32])], Freshness::Live)).await;

        assert!(counted.output.is_ok());
        assert_eq!(counted.calls.get_multiple_accounts, 1);
        assert_eq!(rpc.calls().get_multiple_accounts, 2);
    }

    /// A request with no calls left fetches nothing, and the cache answers it what it holds.
    #[tokio::test]
    async fn a_request_with_no_budget_left_reads_only_the_cache() {
        let rpc = rpc(1, Duration::from_secs(60));
        let (cached, missing) = (Address([1; 32]), Address([2; 32]));
        rpc.accounts(&[cached], Freshness::Live).await.unwrap();

        let zero = RpcBudget::calls(0);
        let hit = crate::counted(zero, rpc.accounts(&[cached], Freshness::Live)).await;
        let miss = crate::counted(zero, rpc.accounts(&[missing], Freshness::Live)).await;

        assert!(hit.output.is_ok());
        assert_eq!(miss.output, Err(ChainError::BudgetExceeded { limit: 0 }));
        assert_eq!(rpc.calls().get_multiple_accounts, 1);
        assert_eq!(rpc.footprint().pending, 0);
    }

    /// A failed fetch stores nothing, so the next request fetches again.
    #[tokio::test]
    async fn a_failed_fetch_stores_nothing() {
        let rpc = rpc(0, Duration::from_secs(60));
        let address = [Address([1; 32])];

        assert!(rpc.accounts(&address, Freshness::Live).await.is_err());
        assert!(rpc.accounts(&address, Freshness::Live).await.is_err());
        assert_eq!(rpc.calls().get_multiple_accounts, 2);
    }

    /// A requester that goes away while its fetch runs leaves no fetch in `pending`. The fetch
    /// still stores its answer, stamped with the time that it was sent.
    #[tokio::test]
    async fn a_dropped_requester_does_not_leave_its_fetch_suspended() {
        let rpc = rpc(1, Duration::from_secs(60));
        let address = Address([1; 32]);
        let before = Instant::now();

        drop(rpc.sources(&[address], Freshness::Live).unwrap());
        for _ in 0..100 {
            if rpc.footprint().pending == 0 {
                break;
            }

            tokio::task::yield_now().await;
        }

        assert_eq!(rpc.footprint().pending, 0);
        let read_at = rpc.inner.state().entries.read(&address).map(|entry| entry.read_at);
        assert!(read_at.is_some_and(|read_at| read_at >= before && read_at <= Instant::now()));
    }

    /// Ten thousand distinct addresses leave the cache within its byte capacity.
    #[tokio::test]
    async fn distinct_addresses_stay_within_the_capacity() {
        let mocks: MocksMap = (0..100).map(|_| (RpcRequest::GetMultipleAccounts, answer(100))).collect();
        let limits = CacheLimits { entry_bytes: 64 * 1024, ..CacheLimits::DEFAULT };
        let config = crate::ChainConfig { max_age: Duration::from_secs(60), simulate_in: SimulateIn::Rpc, limits };
        let rpc = CachedRpc::build(RpcClient::new_mock_with_mocks_map("fails", mocks), "ws://unused", config).chain;

        for chunk in 0..100u16 {
            let addresses: Vec<Address> = (0..100u16)
                .map(|item| {
                    let mut bytes = [0; 32];
                    bytes[..2].copy_from_slice(&chunk.to_le_bytes());
                    bytes[2..4].copy_from_slice(&item.to_le_bytes());

                    Address(bytes)
                })
                .collect();
            rpc.accounts(&addresses, Freshness::Live).await.unwrap();
        }

        assert!(rpc.footprint().entry_bytes <= 64 * 1024);
        assert!(rpc.footprint().entries < 10_000);
    }

    #[test]
    fn a_late_fetch_keeps_the_newer_copy() {
        let mut state = State::new(&CacheLimits::DEFAULT);
        let address = Address([1; 32]);
        let account = |lamports| Some(Account { owner: Address::default(), lamports, data: Vec::new() });
        let observed = |lamports, slot| Observed { account: account(lamports), slot, read_at: Instant::now() };

        state.store(address, observed(2, 9));
        state.store(address, observed(1, 8));

        assert_eq!(state.cached(&address, Freshness::Published, Duration::ZERO), Some(account(2)));
    }

    #[test]
    fn a_subscription_keeps_an_account_fresh_only_while_it_exists() {
        let mut state = State::new(&CacheLimits::DEFAULT);
        let (exists, absent) = (Address([1; 32]), Address([2; 32]));
        let account = Some(Account { owner: Address::default(), lamports: 1, data: Vec::new() });
        state.store(exists, Observed { account, slot: 1, read_at: Instant::now() });
        state.store(absent, Observed { account: None, slot: 1, read_at: Instant::now() });
        for address in [exists, absent] {
            let _ = state.follows.follow(address);
            state.follows.set_live(address);
        }

        assert!(state.cached(&exists, Freshness::Live, Duration::ZERO).is_some());
        assert_eq!(state.cached(&absent, Freshness::Live, Duration::ZERO), None);
        assert_eq!(state.cached(&absent, Freshness::Live, Duration::from_secs(60)), Some(None));
    }
}
