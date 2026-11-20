//! The user tree: an append-only Merkle tree of registered owners, as the circuits hash it. The
//! account holds the frontier only. Each registration keeps the root that its leaf made
//! (`super::registration`), so no registration evicts a root that a pending proof needs.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::tree_node;

use super::FreshLeaf;
use crate::error::PrivateEarnError;

pub const USERS_SEED: &[u8] = b"users";
pub const DEPTH: usize = 20;

type Root = [u8; 32];

pub type Users = Account<UsersV2>;

#[account]
pub struct UsersV2 {
    pub next_index: [u8; 4],
    /// The hash of an empty subtree at each level, leaf level first.
    pub empty: [[u8; 32]; DEPTH],
    /// The left child at each level of the path to the next leaf.
    pub filled: [[u8; 32]; DEPTH],
}

impl UsersV2 {
    /// Writes the empty subtree at each level.
    pub(crate) fn init_tree(&mut self) -> Result<()> {
        let mut node = [0u8; 32];

        for (level, empty) in self.empty.iter_mut().enumerate() {
            *empty = node;
            node = tree_node(&node, &node).map_err(|_| PrivateEarnError::BadData)?;
            if let Some(filled) = self.filled.get_mut(level) {
                *filled = *empty;
            }
        }

        Ok(())
    }

    /// Appends `leaf`, and returns the new root.
    pub(crate) fn insert(&mut self, leaf: FreshLeaf) -> Result<Root> {
        let index = u32::from_le_bytes(self.next_index);
        let mut position = index;
        let mut node = leaf.bytes();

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

        self.next_index = index.checked_add(1).ok_or(PrivateEarnError::TreeFull)?.to_le_bytes();

        Ok(node)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<UsersV2>(), 4 + 32 * (DEPTH + DEPTH));
    }
}
