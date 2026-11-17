use anchor_lang::prelude::*;

pub const BUNKER_SEED: &[u8] = b"bunker";
pub const VAULT_SEED: &[u8] = b"vault";

/// A bunker, at the PDA of `"bunker"` and its owner. Each text that the owner signs names the
/// nonce, and `execute` counts it up, so a signed text runs once.
#[account]
pub struct BunkerV1 {
    pub owner: Address,
    pub nonce: [u8; 8],
    pub bump: u8,
    pub vault_bump: u8,
}

impl BunkerV1 {
    pub fn nonce(&self) -> u64 {
        u64::from_le_bytes(self.nonce)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<BunkerV1>(), 42);
    }
}
