//! The shared PDA's notes of one bunker owner. Each note is in the default ring, under the owner's
//! nullifier key, and carries the owner's mark as its data hash, as the spend circuits require.
//!
//! Each spend publishes a recovery record for each output: its asset, amount and blinding, each
//! padded with a Poseidon of the nullifier secret. So the owner rebuilds every note from the wallet
//! and the chain alone, whatever ciphertext the spend wrote.

use solana_address::Address;
use spr_hasher::primitives::hash_bytes;
use spr_keypair::PublicKey;
use spr_transaction::utxo::Utxo;
use spr_transaction::{Data, Mint, ShieldedKeys as _, SppProofOutputUtxo, WalletUtxo};

use super::field::{add, poseidon, sub};
use super::owner::{number, BunkerOwner};
use super::program::shared_owner;

/// The input and output slots that a spend circuit checks.
pub const SLOTS: usize = 4;
/// Three records for each output slot: the asset, the amount, and the blinding.
pub const RECOVERY_FIELDS: usize = 12;
/// "BNKV": a pad of a recovery record.
const RECOVERY_TAG: u64 = 0x424e_4b56;

pub type Records = [[u8; 32]; RECOVERY_FIELDS];

/// A note of the shared PDA that one owner holds, with what its hash commits to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BunkerNote {
    pub mint: Mint,
    pub amount: u64,
    pub blinding: [u8; 32],
    pub tree_id: u16,
    pub hash: [u8; 32],
}

impl BunkerNote {
    pub fn new(owner: &BunkerOwner, mint: Mint, amount: u64, blinding: [u8; 32], tree_id: u16) -> Result<Self, String> {
        let hash = utxo(mint, amount, blinding).hash(&owner.nullifier_pubkey()?, &owner.mark()?, &[0; 32], tree_id);

        Ok(Self { mint, amount, blinding, tree_id, hash: hash.map_err(text)? })
    }

    pub fn nullifier(&self, owner: &BunkerOwner) -> Result<[u8; 32], String> {
        utxo(self.mint, self.amount, self.blinding).nullifier(&self.hash, &owner.nullifier_key()).map_err(text)
    }

    /// The note as a spend's input. The pool fetches its inclusion proof by `leaf_index`.
    pub fn input(&self, owner: &BunkerOwner, leaf_index: u64) -> Result<WalletUtxo, String> {
        Ok(WalletUtxo {
            utxo: utxo(self.mint, self.amount, self.blinding),
            nullifier_pubkey: owner.nullifier_pubkey()?,
            utxo_hash: self.hash,
            nullifier: self.nullifier(owner)?,
            tx_viewing_key: None,
            data_hash: Some(owner.mark()?),
            ring_data_hash: None,
            tree_id: self.tree_id,
            leaf_index,
            latest_tree_id: None,
            slot: 0,
            tx_signature: Default::default(),
            slot_index: 0,
        })
    }

    /// The asset as a note's hash and the circuits hold it.
    pub fn asset_hash(&self) -> Result<[u8; 32], String> {
        hash_bytes(self.mint.asset.as_array()).map_err(text)
    }
}

/// A new note of `owner` for a spend's outputs. The transaction derives its blinding.
pub fn output(owner: &BunkerOwner, mint: Mint, amount: u64) -> Result<SppProofOutputUtxo, String> {
    Ok(SppProofOutputUtxo {
        asset: mint,
        amount,
        data_hash: Some(owner.mark()?),
        owner_address: Some(owner.shielded_keys()?.address().map_err(text)?),
        ..SppProofOutputUtxo::default()
    })
}

/// The recovery records of a spend's outputs, slot by slot. A slot with no note of the owner is
/// zero.
pub fn recovery_records(owner: &BunkerOwner, outputs: &[BunkerNote]) -> Result<Records, String> {
    let mut records = [[0u8; 32]; RECOVERY_FIELDS];

    for (note, slot) in outputs.iter().zip(records.chunks_mut(3)) {
        let values = [note.asset_hash()?, number(note.amount), note.blinding];

        for ((record, value), part) in slot.iter_mut().zip(values).zip(0u64..) {
            *record = add(&value, &pad(owner, &note.hash, part)?)?;
        }
    }

    Ok(records)
}

pub fn recovery_hash(records: &Records) -> Result<[u8; 32], String> {
    poseidon(records)
}

/// The notes of `owner` among a spend's outputs, from its recovery records. `mints` are the mints
/// that the owner may hold, and `tree_id` is the tree that the spend appended to.
pub fn recover(
    owner: &BunkerOwner,
    output_hashes: &[[u8; 32]],
    records: &Records,
    mints: &[Mint],
    tree_id: u16,
) -> Result<Vec<BunkerNote>, String> {
    let mut notes = Vec::new();

    for (hash, slot) in output_hashes.iter().zip(records.chunks(3)) {
        let [asset, amount, blinding] = slot else { continue };
        let asset = sub(asset, &pad(owner, hash, 0)?)?;
        let amount = sub(amount, &pad(owner, hash, 1)?)?;
        let blinding = sub(blinding, &pad(owner, hash, 2)?)?;

        let Some(amount) = small_number(&amount) else { continue };
        let Some(mint) = mints.iter().find(|mint| hash_bytes(mint.asset.as_array()).ok() == Some(asset)) else {
            continue;
        };

        let note = BunkerNote::new(owner, *mint, amount, blinding, tree_id)?;
        if note.hash == *hash {
            notes.push(note);
        }
    }

    Ok(notes)
}

fn pad(owner: &BunkerOwner, hash: &[u8; 32], part: u64) -> Result<[u8; 32], String> {
    poseidon(&[number(RECOVERY_TAG), owner.secret_field(), *hash, number(part)])
}

/// A field element that fits a `u64`, as an amount.
fn small_number(value: &[u8; 32]) -> Option<u64> {
    let (high, low) = value.split_first_chunk::<24>()?;
    let low = u64::from_be_bytes(*low.first_chunk::<8>()?);

    high.iter().all(|byte| *byte == 0).then_some(low)
}

fn utxo(mint: Mint, amount: u64, blinding: [u8; 32]) -> Utxo {
    Utxo {
        owner: PublicKey::from_pda(&shared_owner()),
        asset: mint,
        amount,
        blinding,
        ring_program_id: None::<Address>,
        data: Data::default(),
    }
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
