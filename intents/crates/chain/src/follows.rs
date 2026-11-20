//! The accounts that the follower keeps current, and the accounts pinned at any age. Each set has a
//! fixed capacity.
//!
//! - The start-up set comes from [`crate::Follower`], which only the start-up read holds. Past its
//!   capacity, an account is refused, and the cache serves it within `max_age`.
//! - The program set comes from the simulator, as the programs that the simulations ran. Past its
//!   capacity, the program read least recently is no longer followed.

use std::collections::{HashMap, HashSet};

use sdp_intents_spec::Address;

/// The capacity of each set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FollowLimits {
    pub accounts: usize,
    pub programs: usize,
    pub pinned: usize,
}

impl FollowLimits {
    /// Program data can hold megabytes, so the program set is the smallest.
    pub const DEFAULT: Self = Self { accounts: 4_096, programs: 64, pinned: 16_384 };
}

/// Whether a set took an account.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Admission {
    Added,
    Known,
    Full,
}

/// A program that the simulator follows, and the program that it displaced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProgramAdmission {
    Known,
    Added { evicted: Option<Address> },
}

pub(crate) struct Follows {
    limits: FollowLimits,
    accounts: HashSet<Address>,
    /// Each program, with the clock of its last simulation.
    programs: HashMap<Address, u64>,
    pinned: HashSet<Address>,
    /// The followed accounts under a live subscription.
    live: HashSet<Address>,
    clock: u64,
}

impl Follows {
    pub(crate) fn new(limits: FollowLimits) -> Self {
        Self {
            limits,
            accounts: HashSet::new(),
            programs: HashMap::new(),
            pinned: HashSet::new(),
            live: HashSet::new(),
            clock: 0,
        }
    }

    pub(crate) fn follow(&mut self, address: Address) -> Admission {
        if self.accounts.contains(&address) {
            return Admission::Known;
        }

        if self.accounts.len() >= self.limits.accounts {
            return Admission::Full;
        }

        self.programs.remove(&address);
        self.accounts.insert(address);

        Admission::Added
    }

    pub(crate) fn follow_program(&mut self, address: Address) -> ProgramAdmission {
        self.clock = self.clock.saturating_add(1);

        if self.limits.programs == 0 || self.accounts.contains(&address) {
            return ProgramAdmission::Known;
        }

        if let Some(last) = self.programs.get_mut(&address) {
            *last = self.clock;

            return ProgramAdmission::Known;
        }

        let evicted = (self.programs.len() >= self.limits.programs)
            .then(|| self.programs.iter().min_by_key(|(_, last)| **last).map(|(address, _)| *address))
            .flatten();

        if let Some(evicted) = evicted {
            self.programs.remove(&evicted);
            self.live.remove(&evicted);
        }

        self.programs.insert(address, self.clock);

        ProgramAdmission::Added { evicted }
    }

    pub(crate) fn pin(&mut self, address: Address) -> Admission {
        if self.pinned.contains(&address) {
            return Admission::Known;
        }

        if self.pinned.len() >= self.limits.pinned {
            return Admission::Full;
        }

        self.pinned.insert(address);

        Admission::Added
    }

    /// The accounts that the follower subscribes to.
    pub(crate) fn wanted(&self) -> Vec<Address> {
        self.accounts.iter().chain(self.programs.keys()).copied().collect()
    }

    pub(crate) fn wants(&self, address: &Address) -> bool {
        self.accounts.contains(address) || self.programs.contains_key(address)
    }

    /// Whether the cache keeps the account's entry at any age.
    pub(crate) fn keeps(&self, address: &Address) -> bool {
        self.wants(address) || self.pinned.contains(address)
    }

    /// Whether the cache serves the account at any age while it exists.
    pub(crate) fn covers(&self, address: &Address) -> bool {
        self.live.contains(address) || self.pinned.contains(address)
    }

    pub(crate) fn set_live(&mut self, address: Address) {
        if self.wants(&address) {
            self.live.insert(address);
        }
    }

    pub(crate) fn set_not_live(&mut self, address: &Address) {
        self.live.remove(address);
    }

    pub(crate) fn clear_live(&mut self) {
        self.live.clear();
    }

    pub(crate) fn footprint(&self) -> FollowFootprint {
        FollowFootprint {
            accounts: self.accounts.len(),
            programs: self.programs.len(),
            pinned: self.pinned.len(),
            live: self.live.len(),
        }
    }
}

/// How many accounts each set holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FollowFootprint {
    pub accounts: usize,
    pub programs: usize,
    pub pinned: usize,
    pub live: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(seed: u16) -> Address {
        let mut bytes = [0; 32];
        bytes[..2].copy_from_slice(&seed.to_le_bytes());

        Address(bytes)
    }

    #[test]
    fn the_start_up_set_refuses_past_its_capacity() {
        let mut follows = Follows::new(FollowLimits { accounts: 2, ..FollowLimits::DEFAULT });

        assert_eq!(follows.follow(address(1)), Admission::Added);
        assert_eq!(follows.follow(address(1)), Admission::Known);
        assert_eq!(follows.follow(address(2)), Admission::Added);
        assert_eq!(follows.follow(address(3)), Admission::Full);
        assert_eq!(follows.wanted().len(), 2);
    }

    /// Ten thousand programs leave the set at its capacity, with the most recent ones in it.
    #[test]
    fn the_program_set_evicts_the_program_simulated_least_recently() {
        let mut follows = Follows::new(FollowLimits { programs: 2, ..FollowLimits::DEFAULT });

        assert_eq!(follows.follow_program(address(1)), ProgramAdmission::Added { evicted: None });
        assert_eq!(follows.follow_program(address(2)), ProgramAdmission::Added { evicted: None });
        assert_eq!(follows.follow_program(address(1)), ProgramAdmission::Known);
        assert_eq!(follows.follow_program(address(3)), ProgramAdmission::Added { evicted: Some(address(2)) });

        (4..10_004).for_each(|seed| {
            let _ = follows.follow_program(address(seed));
        });

        assert_eq!(follows.footprint().programs, 2);
        assert!(follows.wants(&address(10_003)));
    }
}
