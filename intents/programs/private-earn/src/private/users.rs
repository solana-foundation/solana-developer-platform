//! The user tree: an append-only Merkle tree of registered owners, as the circuits hash it. The
//! program keeps the last [`ROOTS`] roots, so a proof made against a root that a later registration
//! replaced still holds.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::tree_node;

use crate::error::PrivateEarnError;

pub const USERS_SEED: &[u8] = b"users";
const DEPTH: usize = 20;
const ROOTS: usize = 32;

#[account]
pub struct UsersV1 {
    pub next_index: [u8; 4],
    pub newest_root: u8,
    /// The hash of an empty subtree at each level, leaf level first.
    pub empty: [[u8; 32]; DEPTH],
    /// The left child at each level of the path to the next leaf.
    pub filled: [[u8; 32]; DEPTH],
    pub roots: [[u8; 32]; ROOTS],
}

#[derive(Accounts)]
pub struct InitUsers {
    #[account(mut)]
    pub payer: Signer,
    #[account(init, payer = payer, seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
    pub system_program: Program<System>,
}

impl InitUsers {
    pub fn init(&mut self) -> Result<()> {
        let users = &mut *self.users;
        let mut node = [0u8; 32];

        for (level, empty) in users.empty.iter_mut().enumerate() {
            *empty = node;
            node = tree_node(&node, &node).map_err(|_| PrivateEarnError::BadData)?;
            if let Some(filled) = users.filled.get_mut(level) {
                *filled = *empty;
            }
        }

        users.roots = [node; ROOTS];

        Ok(())
    }
}

impl UsersV1 {
    pub(crate) fn knows(&self, root: &[u8; 32]) -> bool {
        self.roots.contains(root)
    }

    /// Appends `leaf`, and keeps the new root.
    pub(crate) fn insert(&mut self, leaf: [u8; 32]) -> Result<()> {
        let index = u32::from_le_bytes(self.next_index);
        let mut position = index;
        let mut node = leaf;

        for (empty, filled) in self.empty.iter().zip(self.filled.iter_mut()) {
            let (left, right) = match position & 1 {
                0 => {
                    *filled = node;
                    (node, *empty)
                }
                _ => (*filled, node),
            };
            node = tree_node(&left, &right).map_err(|_| PrivateEarnError::BadData)?;
            position >>= 1;
        }

        require!(position == 0, PrivateEarnError::TreeFull);

        let newest = usize::from(self.newest_root).checked_add(1).ok_or(PrivateEarnError::BadData)? % ROOTS;
        *self.roots.get_mut(newest).ok_or(PrivateEarnError::BadData)? = node;
        self.newest_root = u8::try_from(newest).map_err(|_| PrivateEarnError::BadData)?;
        self.next_index = index.checked_add(1).ok_or(PrivateEarnError::TreeFull)?.to_le_bytes();

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<UsersV1>(), 4 + 1 + 32 * (DEPTH + DEPTH + ROOTS));
    }
}
