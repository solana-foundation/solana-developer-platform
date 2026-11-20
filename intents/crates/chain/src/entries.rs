//! The accounts that the cache holds. The ones that the follower keeps are never evicted, and the
//! follow sets' capacities bound them. The others are bounded by their bytes, and past the bound the
//! entries read least recently go first.

use std::collections::HashMap;
use std::time::Instant;

use sdp_intents_planner::Account;
use sdp_intents_spec::Address;

use crate::follows::Follows;

/// What an entry costs beyond its data: the map slot, the address, and the account's fields.
const ENTRY_OVERHEAD: usize = 128;

/// An account as one RPC read or one notification saw it. `read_at` is when the read was sent, so a
/// slow answer is not younger than it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Observed {
    pub(crate) account: Option<Account>,
    pub(crate) slot: u64,
    pub(crate) read_at: Instant,
}

struct Held {
    observed: Observed,
    last_read: u64,
}

pub(crate) struct Entries {
    held: HashMap<Address, Held>,
    /// The bytes of every entry, kept or not.
    bytes: usize,
    /// The bytes of the entries that the follower does not keep.
    capacity: usize,
    /// The next eviction runs when `bytes` passes this.
    evict_above: usize,
    clock: u64,
}

impl Entries {
    pub(crate) fn new(capacity: usize) -> Self {
        Self { held: HashMap::new(), bytes: 0, capacity, evict_above: capacity, clock: 0 }
    }

    pub(crate) fn read(&mut self, address: &Address) -> Option<&Observed> {
        self.clock = self.clock.saturating_add(1);
        let held = self.held.get_mut(address)?;
        held.last_read = self.clock;

        Some(&held.observed)
    }

    pub(crate) fn insert(&mut self, address: Address, observed: Observed, follows: &Follows) {
        self.clock = self.clock.saturating_add(1);
        self.bytes = self.bytes.saturating_add(weight(&observed));

        if let Some(replaced) = self.held.insert(address, Held { observed, last_read: self.clock }) {
            self.bytes = self.bytes.saturating_sub(weight(&replaced.observed));
        }

        if self.bytes > self.evict_above {
            self.evict(follows);
        }
    }

    /// Once the entries that the follower does not keep pass the capacity, evicts them down to three
    /// quarters of it. The next check waits for another quarter, so that kept entries past the
    /// capacity do not make each insert scan.
    fn evict(&mut self, follows: &Follows) {
        let target = self.capacity.saturating_sub(self.capacity / 4);
        let mut evictable: Vec<(u64, Address, usize)> = self
            .held
            .iter()
            .filter(|(address, _)| !follows.keeps(address))
            .map(|(address, held)| (held.last_read, *address, weight(&held.observed)))
            .collect();
        let mut evictable_bytes = evictable.iter().fold(0usize, |sum, (_, _, bytes)| sum.saturating_add(*bytes));
        let over = evictable_bytes > self.capacity;
        evictable.sort_unstable_by_key(|(last_read, _, _)| *last_read);

        for (_, address, bytes) in evictable {
            if !over || evictable_bytes <= target {
                break;
            }

            self.held.remove(&address);
            self.bytes = self.bytes.saturating_sub(bytes);
            evictable_bytes = evictable_bytes.saturating_sub(bytes);
        }

        self.evict_above = self.bytes.saturating_add(self.capacity / 4).max(self.capacity);
    }

    pub(crate) fn len(&self) -> usize {
        self.held.len()
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
}

fn weight(observed: &Observed) -> usize {
    observed.account.as_ref().map_or(0, |account| account.data.len()).saturating_add(ENTRY_OVERHEAD)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::follows::FollowLimits;

    fn observed(bytes: usize) -> Observed {
        let account = Account { owner: Address::default(), lamports: 1, data: vec![0; bytes] };

        Observed { account: Some(account), slot: 1, read_at: Instant::now() }
    }

    /// Ten thousand addresses that no request reads twice stay within the capacity.
    #[test]
    fn distinct_reads_stay_within_the_capacity() {
        let mut entries = Entries::new(64 * 1024);
        let follows = Follows::new(FollowLimits::DEFAULT);

        for seed in 0..10_000u32 {
            let mut address = [0; 32];
            address[..4].copy_from_slice(&seed.to_le_bytes());
            entries.insert(Address(address), observed(1_000), &follows);
        }

        assert!(entries.bytes() <= 64 * 1024, "{} bytes", entries.bytes());
        assert!(entries.len() < 100);
    }

    /// The entry read least recently goes first, and a followed account stays.
    #[test]
    fn evicts_the_least_recently_read_and_keeps_a_followed_account() {
        let capacity = 3 * (1_000 + ENTRY_OVERHEAD) - 1;
        let mut entries = Entries::new(capacity);
        let mut follows = Follows::new(FollowLimits::DEFAULT);
        let [followed, old, recent, new] = [1, 2, 3, 4].map(|byte| Address([byte; 32]));
        let _ = follows.follow(followed);

        entries.insert(followed, observed(1_000), &follows);
        entries.insert(old, observed(1_000), &follows);
        entries.insert(recent, observed(1_000), &follows);
        entries.read(&recent);
        entries.insert(new, observed(1_000), &follows);

        assert!(entries.read(&followed).is_some());
        assert!(entries.read(&old).is_none());
        assert!(entries.read(&recent).is_some());
    }

    /// Followed accounts past the capacity leave the others their whole capacity.
    #[test]
    fn followed_accounts_do_not_take_the_capacity_of_the_others() {
        let mut entries = Entries::new(10 * (1_000 + ENTRY_OVERHEAD));
        let mut follows = Follows::new(FollowLimits::DEFAULT);
        let followed = Address([1; 32]);
        let _ = follows.follow(followed);
        entries.insert(followed, observed(1_000_000), &follows);

        for seed in 2..12 {
            entries.insert(Address([seed; 32]), observed(1_000), &follows);
        }

        assert!(entries.read(&followed).is_some());
        assert_eq!(entries.len(), 11);
    }
}
