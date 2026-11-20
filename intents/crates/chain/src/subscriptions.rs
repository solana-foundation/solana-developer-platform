//! The follower: one task and one websocket that keep every followed account current, each from an
//! `accountSubscribe` stream on that one connection. While an account's stream is live the cache
//! serves it at any age. When the connection ends, every followed account falls back to `max_age`,
//! and the task connects again.
//!
//! The follow sets in `follows.rs` decide what to follow. This task only applies them, so the
//! connection count is one, and the subscription count is at most the capacity of the sets.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use futures_util::future::{self, BoxFuture};
use futures_util::stream::{self, BoxStream, SelectAll, StreamExt as _};
use solana_account_decoder_client_types::UiAccountEncoding;
use solana_commitment_config::CommitmentConfig;
use solana_pubsub_client::nonblocking::pubsub_client::PubsubClient;
use solana_rpc_client_api::config::RpcAccountInfoConfig;
use solana_rpc_client_api::response::{Response as RpcResponse, UiAccount};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};

use sdp_intents_client::rpc;
use sdp_intents_spec::Address;

use crate::calls::CacheEvent;
use crate::entries::Observed;
use crate::{ChainError, Inner};

const RESTART_DELAY: Duration = Duration::from_secs(1);

/// A change to the follow sets, which the task applies to its connection.
pub(crate) enum Command {
    Follow(Vec<Address>),
    Unfollow(Vec<Address>),
}

/// The task's commands. The task starts at the first command, because it needs a Tokio runtime.
pub(crate) struct Commands {
    sender: UnboundedSender<Command>,
    receiver: Mutex<Option<UnboundedReceiver<Command>>>,
}

impl Commands {
    pub(crate) fn new() -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();

        Self { sender, receiver: Mutex::new(Some(receiver)) }
    }
}

impl Inner {
    /// Sends `command` to the task, and starts the task the first time.
    pub(crate) fn command(self: &Arc<Self>, command: Command) {
        let receiver = self.commands.receiver.lock().unwrap_or_else(PoisonError::into_inner).take();

        if let Some(receiver) = receiver {
            tokio::spawn(run(Arc::downgrade(self), receiver));
        }

        let _ = self.commands.sender.send(command);
    }
}

/// Why a connection ended.
enum Ended {
    /// The cache is gone.
    Closed,
    /// The task had nothing to follow, and now has.
    Woken,
    Failed(ChainError),
}

type Unsubscribe = Box<dyn FnOnce() -> BoxFuture<'static, ()> + Send>;

/// Each account's notifications, then `None` when its stream ends.
type Updates<'c> = SelectAll<BoxStream<'c, (Address, Option<RpcResponse<UiAccount>>)>>;

/// The task holds the cache weakly, so that it ends with the cache.
async fn run(inner: Weak<Inner>, mut commands: UnboundedReceiver<Command>) {
    loop {
        let ended = connection(&inner, &mut commands).await;
        let Some(strong) = inner.upgrade() else { return };
        strong.state().follows.clear_live();

        match ended {
            Ended::Closed => return,
            Ended::Woken => continue,
            Ended::Failed(error) => {
                strong.rpc.note(CacheEvent::SubscriptionRestarts, 1);
                eprintln!("the follower's connection ended: {error}");
            }
        }

        drop(strong);
        tokio::time::sleep(RESTART_DELAY).await;
    }
}

async fn connection(inner: &Weak<Inner>, commands: &mut UnboundedReceiver<Command>) -> Ended {
    let Some((ws_url, wanted)) = inner.upgrade().map(|inner| (inner.ws_url.clone(), inner.state().follows.wanted()))
    else {
        return Ended::Closed;
    };

    if wanted.is_empty() {
        return match commands.recv().await {
            Some(_) => Ended::Woken,
            None => Ended::Closed,
        };
    }

    let client = match PubsubClient::new(ws_url.as_str()).await {
        Ok(client) => client,
        Err(error) => return Ended::Failed(ChainError::Rpc(error.to_string())),
    };
    let mut updates: Updates<'_> = SelectAll::new();
    let mut subscribed: HashMap<Address, Unsubscribe> = HashMap::new();

    if let Err(error) = subscribe(&client, inner, &wanted, &mut updates, &mut subscribed).await {
        return Ended::Failed(error);
    }

    loop {
        tokio::select! {
            command = commands.recv() => {
                let applied = match command {
                    None => return Ended::Closed,
                    Some(Command::Follow(addresses)) => {
                        let new: Vec<Address> =
                            addresses.into_iter().filter(|address| !subscribed.contains_key(address)).collect();

                        subscribe(&client, inner, &new, &mut updates, &mut subscribed).await
                    }
                    Some(Command::Unfollow(addresses)) => {
                        unsubscribe(inner, &addresses, &mut subscribed).await;
                        Ok(())
                    }
                };

                if let Err(error) = applied {
                    return Ended::Failed(error);
                }
            }
            Some((address, update)) = updates.next(), if !updates.is_empty() => {
                let stored = match update {
                    Some(update) => store(inner, address, &update),
                    None if subscribed.contains_key(&address) => {
                        Err(ChainError::Rpc(format!("the stream of {} ended", rpc::base58(address))))
                    }
                    None => Ok(()),
                };

                if let Err(error) = stored {
                    return Ended::Failed(error);
                }
            }
        }
    }
}

/// Subscribes to each address, then fetches them once, so that the cache also holds a change from
/// before each stream started.
async fn subscribe<'c>(
    client: &'c PubsubClient,
    inner: &Weak<Inner>,
    addresses: &[Address],
    updates: &mut Updates<'c>,
    subscribed: &mut HashMap<Address, Unsubscribe>,
) -> Result<(), ChainError> {
    if addresses.is_empty() {
        return Ok(());
    }

    let config = RpcAccountInfoConfig {
        encoding: Some(UiAccountEncoding::Base64),
        commitment: Some(CommitmentConfig::processed()),
        ..RpcAccountInfoConfig::default()
    };

    for address in addresses {
        let (stream, unsubscribe) = client
            .account_subscribe(&rpc::solana_address(*address), Some(config.clone()))
            .await
            .map_err(|error| ChainError::Rpc(error.to_string()))?;
        let address = *address;
        let ended = stream::once(future::ready((address, None)));

        updates.push(stream.map(move |update| (address, Some(update))).chain(ended).boxed());
        subscribed.insert(address, unsubscribe);
    }

    let Some(strong) = inner.upgrade() else { return Ok(()) };
    let fetched = strong.fetch_unbudgeted(addresses).await?;
    let mut state = strong.state();
    state.store_fetched(addresses, &fetched);
    addresses.iter().for_each(|address| state.follows.set_live(*address));

    Ok(())
}

async fn unsubscribe(inner: &Weak<Inner>, addresses: &[Address], subscribed: &mut HashMap<Address, Unsubscribe>) {
    for address in addresses {
        if let Some(unsubscribe) = subscribed.remove(address) {
            unsubscribe().await;
        }

        if let Some(inner) = inner.upgrade() {
            inner.state().follows.set_not_live(address);
        }
    }
}

fn store(inner: &Weak<Inner>, address: Address, update: &RpcResponse<UiAccount>) -> Result<(), ChainError> {
    let account = rpc::ui_account(&update.value)?;
    let exists = account.lamports > 0;
    let observed = Observed { account: exists.then_some(account), slot: update.context.slot, read_at: Instant::now() };

    if let Some(inner) = inner.upgrade() {
        inner.state().store(address, observed);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use futures_util::SinkExt as _;
    use serde_json::{json, Value};
    use solana_rpc_client::mock_sender::MocksMap;
    use solana_rpc_client::nonblocking::rpc_client::RpcClient;
    use solana_rpc_client_api::request::RpcRequest;
    use tokio_tungstenite::tungstenite::Message;

    use crate::{CacheLimits, CachedRpc, ChainConfig, FollowLimits, SimulateIn};

    use super::*;

    /// What a pubsub server saw: its connections and its `accountSubscribe` calls.
    #[derive(Default)]
    struct Seen {
        connections: AtomicUsize,
        subscriptions: AtomicUsize,
    }

    /// A pubsub server that answers each `accountSubscribe` with a new subscription and sends no
    /// notification.
    async fn pubsub(seen: Arc<Seen>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());

        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                seen.connections.fetch_add(1, Ordering::Relaxed);
                let seen = Arc::clone(&seen);

                tokio::spawn(async move {
                    let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else { return };

                    while let Some(Ok(Message::Text(text))) = socket.next().await {
                        let request: Value = serde_json::from_str(&text).unwrap_or_default();
                        let subscription = seen.subscriptions.fetch_add(1, Ordering::Relaxed);
                        let answer = json!({ "jsonrpc": "2.0", "result": subscription, "id": request["id"] });

                        if socket.send(Message::Text(answer.to_string().into())).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });

        url
    }

    fn absent(count: usize) -> (RpcRequest, Value) {
        (RpcRequest::GetMultipleAccounts, json!({ "context": { "slot": 1 }, "value": vec![Value::Null; count] }))
    }

    /// Fifty followed accounts share one connection, and a set of capacity 10 takes 10 of them.
    #[tokio::test]
    async fn the_follower_holds_one_connection_and_at_most_its_capacity() {
        let seen = Arc::new(Seen::default());
        let url = pubsub(Arc::clone(&seen)).await;
        let mocks: MocksMap = [absent(50), absent(10)].into_iter().collect();
        let limits =
            CacheLimits { follows: FollowLimits { accounts: 10, ..FollowLimits::DEFAULT }, ..CacheLimits::DEFAULT };
        let config = ChainConfig { max_age: Duration::from_secs(60), simulate_in: SimulateIn::Rpc, limits };
        let followed = CachedRpc::build(RpcClient::new_mock_with_mocks_map("fails", mocks), &url, config);
        let addresses: Vec<Address> = (0..50).map(|seed| Address([seed; 32])).collect();

        let admitted = followed.follower.follow(&addresses).await.unwrap();
        for _ in 0..200 {
            if followed.chain.footprint().follows.live == 10 {
                break;
            }

            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        assert_eq!((admitted.taken, admitted.refused), (10, 40));
        assert_eq!(followed.chain.footprint().follows.live, 10);
        assert_eq!(seen.connections.load(Ordering::Relaxed), 1);
        assert_eq!(seen.subscriptions.load(Ordering::Relaxed), 10);
    }
}
