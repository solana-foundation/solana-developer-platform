//! A registration: one account for each leaf of the user tree, at the PDA of `"registration"` and
//! the leaf. `register` creates it with Anchor's `init`, so a leaf enters the tree once, and the
//! registrant pays its rent. It keeps the root that its leaf made, and a spend's proof holds only
//! against a root that a registration keeps. No write removes a root, so a proof stays valid
//! however many owners register after it.

use anchor_lang::prelude::*;

pub const REGISTRATION_SEED: &[u8] = b"registration";

#[account]
pub struct RegistrationV1 {
    pub leaf: [u8; 32],
    /// The tree's root after the leaf.
    pub root: [u8; 32],
}

/// A leaf that the tree does not hold yet. Only [`FreshLeaf::of`] makes one, from the
/// registration that `register` creates at the leaf's address.
pub(crate) struct FreshLeaf([u8; 32]);

impl FreshLeaf {
    pub(crate) fn of(registration: &Account<RegistrationV1>) -> Self {
        Self(registration.leaf)
    }

    pub(crate) fn bytes(&self) -> [u8; 32] {
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<RegistrationV1>(), 64);
    }
}
