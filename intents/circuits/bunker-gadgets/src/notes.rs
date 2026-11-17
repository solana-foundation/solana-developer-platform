//! A Privacy Rings spend of the shared owner's notes. The pool's own proof shows that
//! `private_tx_hash` hashes the spend's notes, so this circuit computes it again from notes that are
//! all the signer's: owned by the shared PDA, in the default ring, with the signer's registered
//! nullifier key, and marked with the signer's data. The one exception is a transfer's output, which
//! the recipient owns, with no data, and which holds the asset and amount that the text names. Each
//! output also gets a recovery record, so the signer finds it again with no ciphertext of the pool.
//!
//! `utxo_hash = Poseidon(3, tree_id, asset, amount, data_hash, ring_hash, Poseidon(owner_hash,
//! blinding))`, `owner_hash = Poseidon(identity, nullifier_pk)`, and `private_tx_hash =
//! Poseidon(input_chain, output_chain, address_chain, blinding)`, where a chain folds its nonzero
//! entries in order with `Poseidon(chain, entry)`, from the first one.

use xark::{Field, input, require_eq};

use crate::poseidon::{hash1, hash2, hash4, hash6, hash7, hash12};

pub const SLOTS: usize = 4;
/// The domain of a real note's hash, as the pool's `UTXO_DOMAIN`.
const UTXO_DOMAIN: u64 = 3;
/// "BNKR": the data that marks each note of one owner.
pub const MARK_TAG: u64 = 0x424e_4b52;
/// "BNKL": a leaf of the user tree.
pub const LEAF_TAG: u64 = 0x424e_4b4c;
/// "BNKV": a pad of a recovery record.
pub const RECOVERY_TAG: u64 = 0x424e_4b56;

/// What the signer's notes share, from the signer's key and nullifier secret.
#[derive(Clone, Copy)]
pub struct Holder {
    pub secret: Field,
    pub nullifier_pk: Field,
    pub mark: Field,
    pub owner_hash: Field,
}

impl Holder {
    /// `identity` is the shared PDA's, as the pool hashes an owner's key.
    pub fn new(owner_words: [Field; 4], secret: Field, identity: Field) -> Self {
        let nullifier_pk = hash1([secret]);
        let mark = hash6([
            Field::from(MARK_TAG),
            owner_words[0],
            owner_words[1],
            owner_words[2],
            owner_words[3],
            nullifier_pk,
        ]);

        Self { secret, nullifier_pk, mark, owner_hash: hash2([identity, nullifier_pk]) }
    }
}

/// The user tree's leaf of an owner: a hash of the key and the nullifier key, which hides both.
pub fn leaf(owner_words: [Field; 4], nullifier_pk: Field) -> Field {
    hash6([Field::from(LEAF_TAG), owner_words[0], owner_words[1], owner_words[2], owner_words[3], nullifier_pk])
}

/// The spend's input and output slots, and the parts of `private_tx_hash` that come from neither.
/// `*_real` is 1 for a slot that holds a note, and 0 for an unused slot.
#[input]
pub struct Notes {
    pub input_real: [Field; 4],
    pub input_tree: [Field; 4],
    pub input_asset: [Field; 4],
    pub input_amount: [Field; 4],
    pub input_blinding: [Field; 4],
    pub output_real: [Field; 4],
    /// 1 for the output that a transfer pays to the recipient.
    pub output_recipient: [Field; 4],
    pub output_tree: [Field; 4],
    pub output_asset: [Field; 4],
    pub output_amount: [Field; 4],
    pub output_blinding: [Field; 4],
    pub address_chain: Field,
    pub blinding: Field,
}

/// The spend's `private_tx_hash`, and the hash of its outputs' recovery records.
pub struct Bound {
    pub private_tx_hash: Field,
    pub recovery_hash: Field,
}

/// A transfer's recipient and what the text names. `transfer` is 0 when the text names none, and
/// then no output may be the recipient's.
#[derive(Clone, Copy)]
pub struct Recipient {
    pub owner_hash: Field,
    pub transfer: Field,
    pub asset: Field,
    pub amount: Field,
}

impl Notes {
    pub fn bind(self, holder: Holder, recipient: Recipient) -> Bound {
        let owned = Owners::all(holder);
        let outputs_owned = Owners::outputs(holder, recipient, &self);
        let inputs = hashes(owned, self.input_tree, self.input_asset, self.input_amount, self.input_blinding);
        let outputs =
            hashes(outputs_owned, self.output_tree, self.output_asset, self.output_amount, self.output_blinding);

        let private_tx_hash = hash4([
            chain(self.input_real, inputs),
            chain(self.output_real, outputs),
            self.address_chain,
            self.blinding,
        ]);

        let mut records = [Field::from(0u8); 12];
        let mut slot = 0usize;
        while slot < SLOTS {
            let real = self.output_real[slot];
            let values = [self.output_asset[slot], self.output_amount[slot], self.output_blinding[slot]];
            let mut part = 0usize;
            while part < 3 {
                let pad = hash4([Field::from(RECOVERY_TAG), holder.secret, outputs[slot], Field::from(part as u64)]);
                records[3 * slot + part] = real * (values[part] + pad);
                part += 1;
            }
            slot += 1;
        }

        Bound { private_tx_hash, recovery_hash: hash12(records) }
    }
}

/// The owner hash and the data hash of each slot.
#[derive(Clone, Copy)]
struct Owners {
    owner_hash: [Field; 4],
    data_hash: [Field; 4],
}

impl Owners {
    fn all(holder: Holder) -> Self {
        Self { owner_hash: [holder.owner_hash; 4], data_hash: [holder.mark; 4] }
    }

    /// The signer's for each output, but the recipient's for the one output that a transfer pays.
    /// That output holds what the text names.
    fn outputs(holder: Holder, recipient: Recipient, notes: &Notes) -> Self {
        let one = Field::from(1u8);
        let zero = Field::from(0u8);
        let mut owners = Self::all(holder);
        let mut paid = zero;
        let mut slot = 0usize;
        while slot < SLOTS {
            let to_recipient = notes.output_recipient[slot];
            to_recipient.require_bool();
            require_eq(to_recipient * (one - notes.output_real[slot]), zero);
            require_eq(to_recipient * (notes.output_asset[slot] - recipient.asset), zero);
            require_eq(to_recipient * (notes.output_amount[slot] - recipient.amount), zero);

            owners.owner_hash[slot] = to_recipient * recipient.owner_hash + (one - to_recipient) * holder.owner_hash;
            owners.data_hash[slot] = (one - to_recipient) * holder.mark;
            paid = paid + to_recipient;
            slot += 1;
        }
        require_eq(paid, recipient.transfer);

        owners
    }
}

fn hashes(owners: Owners, tree: [Field; 4], asset: [Field; 4], amount: [Field; 4], blinding: [Field; 4]) -> [Field; 4] {
    let default_ring = hash2([Field::from(0u8), Field::from(0u8)]);
    let mut hashes = [Field::from(0u8); 4];
    let mut slot = 0usize;
    while slot < SLOTS {
        let owner_utxo_hash = hash2([owners.owner_hash[slot], blinding[slot]]);
        hashes[slot] = hash7([
            Field::from(UTXO_DOMAIN),
            tree[slot],
            asset[slot],
            amount[slot],
            owners.data_hash[slot],
            default_ring,
            owner_utxo_hash,
        ]);
        slot += 1;
    }

    hashes
}

/// The nonzero entries of `hashes`, the ones that `real` marks, folded in order.
fn chain(real: [Field; 4], hashes: [Field; 4]) -> Field {
    let one = Field::from(1u8);
    let mut chain = Field::from(0u8);
    let mut started = Field::from(0u8);
    let mut slot = 0usize;
    while slot < SLOTS {
        let is_real = real[slot];
        is_real.require_bool();

        let extended = started * hash2([chain, hashes[slot]]) + (one - started) * hashes[slot];
        chain = is_real * extended + (one - is_real) * chain;
        started = started + is_real - started * is_real;
        slot += 1;
    }

    chain
}
