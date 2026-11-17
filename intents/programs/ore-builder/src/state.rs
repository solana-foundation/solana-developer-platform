//! The ORE and ORE Stake accounts that the builder reads, in their onchain layouts. Steel writes an
//! 8-byte discriminator, then the struct, so each struct here has alignment 1 and is read in place.

use bytemuck::{Pod, Zeroable};
use pinocchio::account::{AccountView, Ref};
use pinocchio::address::Address;

use crate::{ORE_PROGRAM, STAKE_PROGRAM};

/// The number of squares on the board.
pub const SQUARES: usize = 25;

/// The singleton that holds the current round.
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
pub struct BoardV1 {
    pub discriminator: [u8; 8],
    pub round_id: [u8; 8],
    pub start_slot: [u8; 8],
    pub end_slot: [u8; 8],
    pub production_cost_ema: [u8; 8],
}

/// The fields of a miner that the builder reads. The account holds more after `round_id`.
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
pub struct MinerHeadV1 {
    pub discriminator: [u8; 8],
    pub authority: [u8; 32],
    pub auto_return: [u8; 8],
    pub checkpoint_id: [u8; 8],
    pub checkpoint_fee: [u8; 8],
    pub sol: [[u8; 8]; SQUARES],
    pub mass: [[u8; 8]; SQUARES],
    pub sol_cumulative: [[u8; 8]; SQUARES],
    pub round_id: [u8; 8],
}

/// The data length of a miner account, which sets the rent of a new miner.
pub const MINER_LEN: usize = 752;

/// The fields of an ORE Stake account that the builder reads. The account holds more after
/// `compound_fee`.
#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
pub struct StakeHeadV1 {
    pub discriminator: [u8; 8],
    pub authority: [u8; 32],
    pub balance: [u8; 8],
    pub compound_fee: [u8; 8],
}

pub trait OreAccount: Pod {
    const PROGRAM: Address;
    const DISCRIMINATOR: u8;

    fn discriminator(&self) -> &[u8; 8];
}

impl OreAccount for BoardV1 {
    const PROGRAM: Address = ORE_PROGRAM;
    const DISCRIMINATOR: u8 = 105;

    fn discriminator(&self) -> &[u8; 8] {
        &self.discriminator
    }
}

impl OreAccount for MinerHeadV1 {
    const PROGRAM: Address = ORE_PROGRAM;
    const DISCRIMINATOR: u8 = 103;

    fn discriminator(&self) -> &[u8; 8] {
        &self.discriminator
    }
}

impl OreAccount for StakeHeadV1 {
    const PROGRAM: Address = STAKE_PROGRAM;
    const DISCRIMINATOR: u8 = 108;

    fn discriminator(&self) -> &[u8; 8] {
        &self.discriminator
    }
}

impl BoardV1 {
    pub fn round_id(&self) -> u64 {
        u64::from_le_bytes(self.round_id)
    }

    /// Whether a deploy at `slot` falls in the round. A round that no deploy started yet has an end
    /// of `u64::MAX`, and the first deploy starts it.
    pub fn accepts_deploys_at(&self, slot: u64) -> bool {
        let start = u64::from_le_bytes(self.start_slot);
        let end = u64::from_le_bytes(self.end_slot);

        end == u64::MAX || (start..end).contains(&slot)
    }
}

impl MinerHeadV1 {
    pub fn round_id(&self) -> u64 {
        u64::from_le_bytes(self.round_id)
    }

    pub fn checkpoint_fee(&self) -> u64 {
        u64::from_le_bytes(self.checkpoint_fee)
    }

    /// Whether ORE refuses a deploy into round `current` until the miner checkpoints.
    pub fn owes_checkpoint(&self, current: u64) -> bool {
        self.round_id() != current && u64::from_le_bytes(self.checkpoint_id) != self.round_id()
    }

    /// The SOL that the miner holds on `square` in its round.
    pub fn deployed_on(&self, square: u8) -> u64 {
        self.sol.get(usize::from(square)).map_or(0, |amount| u64::from_le_bytes(*amount))
    }
}

impl StakeHeadV1 {
    pub fn authority(&self) -> Address {
        Address::new_from_array(self.authority)
    }

    pub fn compound_fee(&self) -> u64 {
        u64::from_le_bytes(self.compound_fee)
    }
}

/// `account` as `T`, read in place, or `None` when `T::PROGRAM` does not own it or its data is not
/// a `T`.
pub fn read<T: OreAccount>(account: &AccountView) -> Option<Ref<'_, T>> {
    if !account.owned_by(&T::PROGRAM) {
        return None;
    }

    let data = account.try_borrow().ok()?;

    Ref::filter_map(data, cast::<T>).ok()
}

fn cast<T: OreAccount>(data: &[u8]) -> Option<&T> {
    let value: &T = bytemuck::try_from_bytes(data.get(..core::mem::size_of::<T>())?).ok()?;
    let [kind, padding @ ..] = value.discriminator();

    (*kind == T::DISCRIMINATOR && padding.iter().all(|byte| *byte == 0)).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_layouts_have_the_offsets_of_the_mainnet_accounts() {
        assert_eq!(core::mem::size_of::<BoardV1>(), 40);
        assert_eq!(core::mem::offset_of!(MinerHeadV1, round_id), 664);
        assert_eq!(core::mem::size_of::<MinerHeadV1>(), 672);
        assert_eq!(core::mem::align_of::<MinerHeadV1>(), 1);
        assert_eq!(core::mem::offset_of!(StakeHeadV1, compound_fee), 48);
        assert_eq!(core::mem::size_of::<StakeHeadV1>(), 56);
        assert_eq!(core::mem::align_of::<StakeHeadV1>(), 1);
    }
}
