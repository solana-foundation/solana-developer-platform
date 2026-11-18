//! The user tree: an append-only Merkle tree of registered owners, as the circuits hash it. The
//! account's tail keeps the last [`ROOTS`] roots as a ring, so a proof made against a root that a
//! later registration replaced still holds. The tail grows by one root for each registration until
//! it holds [`ROOTS`]. `init_users` pays the rent of the full account, so `register` takes no payer.

use anchor_lang::accounts::Slab;
use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::tree_node;

use crate::error::PrivateEarnError;

pub const USERS_SEED: &[u8] = b"users";
const DEPTH: usize = 20;
pub const ROOTS: u16 = 1024;

type Root = [u8; 32];

/// The tree's frontier, then the roots as the tail.
pub type Users = Slab<UsersV1, [u8; 32]>;

#[account]
pub struct UsersV1 {
    pub next_index: [u8; 4],
    /// The tail slot that the next root takes. It holds the oldest root once the tail is full.
    pub next_root_slot: [u8; 2],
    /// The hash of an empty subtree at each level, leaf level first.
    pub empty: [[u8; 32]; DEPTH],
    /// The left child at each level of the path to the next leaf.
    pub filled: [[u8; 32]; DEPTH],
}

/// The user tree with its roots. Each method reads the account in place.
pub(crate) trait UserTree {
    /// Fills an empty tree, and keeps its root as the first root.
    fn init_tree(&mut self) -> Result<()>;

    /// Whether the tail keeps `root`. It scans every slot, at about 5 compute units each.
    fn knows(&self, root: &Root) -> bool;

    /// Appends `leaf`, and keeps the new root over the oldest once the tail is full.
    fn insert(&mut self, leaf: Root) -> Result<()>;
}

impl UserTree for Users {
    fn init_tree(&mut self) -> Result<()> {
        let root = self.fill_empty()?;
        keep_root(self, root)
    }

    fn knows(&self, root: &Root) -> bool {
        self.as_slice().contains(root)
    }

    fn insert(&mut self, leaf: Root) -> Result<()> {
        let root = self.append(leaf)?;
        keep_root(self, root)
    }
}

/// Appends `root` while the tail is short, and writes it over the oldest root after.
fn keep_root(users: &mut Users, root: Root) -> Result<()> {
    let slot = u16::from_le_bytes(users.next_root_slot);
    let len = users.len();

    if usize::from(slot) == len {
        let grown = u32::try_from(len.checked_add(1).ok_or(PrivateEarnError::BadData)?)
            .map_err(|_| PrivateEarnError::BadData)?;
        users.resize_to_capacity(grown)?;
        users.try_push(root)?;
    } else {
        *users.get_mut(usize::from(slot)).ok_or(PrivateEarnError::BadData)? = root;
    }

    users.next_root_slot = (slot.checked_add(1).ok_or(PrivateEarnError::BadData)? % ROOTS).to_le_bytes();

    Ok(())
}

impl UsersV1 {
    /// The account's size with every root kept, which `init_users` pays the rent of.
    pub const FULL_SPACE: usize = Users::space_for(ROOTS as u32);

    /// Writes the empty subtree at each level, and returns the empty tree's root.
    fn fill_empty(&mut self) -> Result<Root> {
        let mut node = [0u8; 32];

        for (level, empty) in self.empty.iter_mut().enumerate() {
            *empty = node;
            node = tree_node(&node, &node).map_err(|_| PrivateEarnError::BadData)?;
            if let Some(filled) = self.filled.get_mut(level) {
                *filled = *empty;
            }
        }

        Ok(node)
    }

    /// Appends `leaf`, and returns the new root.
    fn append(&mut self, leaf: Root) -> Result<Root> {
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

        self.next_index = index.checked_add(1).ok_or(PrivateEarnError::TreeFull)?.to_le_bytes();

        Ok(node)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<UsersV1>(), 4 + 2 + 32 * (DEPTH + DEPTH));
        // The discriminator, the frontier, the tail's length, then the roots.
        assert_eq!(Users::space_for(1), 8 + 1286 + 4 + 32);
        assert_eq!(UsersV1::FULL_SPACE, 8 + 1286 + 4 + 32 * 1024);
    }
}
