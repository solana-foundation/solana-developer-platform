//! A spend circuit's inputs for one proved pool spend: the owner's registered keys, the notes as
//! the pool proved them, and the statement that the program checks. The pool adds 0 to
//! `private_tx_hash` for a dummy or an address slot, and the circuit leaves 0 out of each chain,
//! so the circuit takes the real notes in order.

use bunker_gadgets::notes::Notes;
use bunker_gadgets::statement::{Keys, Statement};
use bunker_gadgets::transfer::{Transfer, AMOUNT_DIGITS, MINT_BYTES, MINT_DIGITS};
use spr_hasher::hash_chain::create_nonzero_hash_chain_from_slice;
use spr_instruction::{derive_private_tx_blinding, PrivateTxHash};
use spr_keypair::hash::owner_hash;
use spr_keypair::{PublicKey, ShieldedAddress};
use spr_transaction::instructions::transact::SppProofInputs;
use spr_transaction::utxo::SppProofInputUtxo;
use xark::Field;

use super::field::{field, poseidon};
use super::notes::{recovery_hash, recovery_records, BunkerNote, Records, SLOTS};
use super::owner::{number, BunkerOwner};
use super::program::shared_owner;
use super::tree::UserTree;
use crate::ring::RingSpend;

/// The text sizes of the two spend circuits, after padding with spaces.
pub const SMALL_TEXT: usize = 552;
pub const LARGE_TEXT: usize = 1_224;
const ELEMENT_TEXT: usize = 24;
const FIRST_FOLD: usize = 12;
const NEXT_FOLD: usize = 11;

pub struct SpendWitness {
    pub keys: Keys,
    pub notes: Notes,
    pub transfer: Transfer,
    pub statement: Statement,
    pub users_root: [u8; 32],
    pub records: Records,
    /// The spend's new notes, in the order that the spend appends them: the owner's, and a
    /// transfer's note to its recipient.
    pub outputs: Vec<BunkerNote>,
}

/// `text` padded with spaces to the size of the circuit that signs it.
pub fn padded_text(text: &str) -> Result<Vec<u8>, String> {
    let size = match text.len() {
        len if len <= SMALL_TEXT => SMALL_TEXT,
        len if len <= LARGE_TEXT => LARGE_TEXT,
        len => return Err(format!("the text has {len} bytes, and a bunker signs at most {LARGE_TEXT}")),
    };
    let mut padded = text.as_bytes().to_vec();
    padded.resize(size, b' ');

    Ok(padded)
}

/// The commitment that the program recomputes with `sol_poseidon`: each 24 bytes after 8 zero
/// bytes as an element, 12 elements folded, then the result and up to 11 more each time.
pub fn text_commitment(padded: &[u8]) -> Result<[u8; 32], String> {
    let elements: Vec<[u8; 32]> = padded
        .chunks(ELEMENT_TEXT)
        .map(|chunk| {
            let mut element = [0u8; 32];
            element.get_mut(32 - ELEMENT_TEXT..).ok_or("an element has 32 bytes")?.copy_from_slice(chunk);
            Ok(element)
        })
        .collect::<Result<_, String>>()?;
    let (first, rest) = elements.split_at_checked(FIRST_FOLD).ok_or("the text is too short")?;

    rest.chunks(NEXT_FOLD)
        .try_fold(poseidon(first)?, |commitment, chunk| poseidon(&[&[commitment][..], chunk].concat()))
}

impl SpendWitness {
    /// The witness of `spend` by `owner`, registered in `tree`. `public` is the padded text as the
    /// program renders it, with a transfer's values masked. `recipient` is the registered address
    /// of a transfer's recipient, whose one output the circuit allows.
    pub fn new(
        owner: &BunkerOwner,
        tree: &UserTree,
        spend: &RingSpend,
        public: &[u8],
        recipient: Option<&ShieldedAddress>,
    ) -> Result<Self, String> {
        let leaf = owner.leaf()?;
        let index = tree.position(&leaf).ok_or("the owner is not registered")?;
        let path = tree.path(index)?;
        let users_root = tree.root()?;

        let inputs = published_inputs(&spend.proof_inputs.input_utxos)?;
        let outputs = published_outputs(owner, recipient, &spend.proof_inputs)?;
        let parts = tx_hash_parts(spend)?;
        let paid = outputs.iter().find(|output| output.to_recipient).map(|output| output.note);

        let notes_out: Vec<BunkerNote> = outputs.iter().map(|output| output.note).collect();
        let records = recovery_records(owner, &notes_out)?;
        let identity = PublicKey::from_pda(&shared_owner()).owner_proof_input_hash().map_err(text)?;
        let recipient_owner_hash = match (recipient, paid) {
            (Some(recipient), Some(_)) => {
                owner_hash(&recipient.signing_pubkey, &recipient.nullifier_pubkey).map_err(text)?
            }
            (None, None) => [0; 32],
            _ => return Err("a transfer pays its recipient one output".to_owned()),
        };
        let statement = Statement {
            text_commitment: field(&text_commitment(public)?),
            private_tx_hash: field(&spend.private_tx_hash),
            users_root: field(&users_root),
            identity: field(&identity),
            recovery_hash: field(&recovery_hash(&records)?),
            recipient_owner_hash: field(&recipient_owner_hash),
        };

        Ok(Self {
            keys: Keys {
                secret: field(&owner.secret_field()),
                siblings: path.siblings.map(|sibling| field(&sibling)),
                index_bits: path.index_bits.map(Field::from),
            },
            notes: notes(&inputs, &outputs, &parts)?,
            transfer: paid.map_or_else(no_transfer, |note| transfer_values(&note)),
            statement,
            users_root,
            records,
            outputs: notes_out,
        })
    }
}

/// An output of the spend, and whether it is a transfer's note to its recipient.
#[derive(Clone, Copy)]
struct Output {
    note: BunkerNote,
    to_recipient: bool,
}

/// The values of a transfer, which the circuit renders into the signed text.
fn transfer_values(note: &BunkerNote) -> Transfer {
    let mint = note.mint.asset.to_bytes();

    Transfer {
        amount_digits: decimal_digits(note.amount).map(Field::from),
        mint: mint.map(|byte| Field::from(u64::from(byte))),
        mint_digits: base58_digits(&mint).map(Field::from),
    }
}

/// What a spend that names no transfer passes.
fn no_transfer() -> Transfer {
    Transfer {
        amount_digits: [Field::from(0u8); AMOUNT_DIGITS],
        mint: [Field::from(0u8); MINT_BYTES],
        mint_digits: [Field::from(0u8); MINT_DIGITS],
    }
}

/// The decimal digits of `amount`, most significant first.
fn decimal_digits(amount: u64) -> [u64; AMOUNT_DIGITS] {
    let mut digits = [0u64; AMOUNT_DIGITS];
    let mut rest = amount;
    for digit in digits.iter_mut().rev() {
        *digit = rest % 10;
        rest /= 10;
    }

    digits
}

/// The base58 digits of 32 bytes as one number, most significant first.
fn base58_digits(bytes: &[u8; MINT_BYTES]) -> [u64; MINT_DIGITS] {
    let mut number = *bytes;
    let mut digits = [0u64; MINT_DIGITS];
    for digit in digits.iter_mut().rev() {
        // Each remainder is below 58, so a step's value is below 58 * 256 + 256.
        let remainder = number.iter_mut().fold(0u32, |remainder, byte| {
            let value = remainder.saturating_mul(256).saturating_add(u32::from(*byte));
            *byte = u8::try_from(value / 58).unwrap_or(u8::MAX);
            value % 58
        });
        *digit = u64::from(remainder);
    }

    digits
}

/// The notes that the circuit computes `private_tx_hash` from, real ones first in each slot list.
fn notes(inputs: &[BunkerNote], outputs: &[Output], parts: &TxHashParts) -> Result<Notes, String> {
    let slots = Slots::new(inputs)?;
    let out = Slots::new(&outputs.iter().map(|output| output.note).collect::<Vec<_>>())?;
    let to_recipient = |slot: usize| outputs.get(slot).is_some_and(|output| output.to_recipient);

    Ok(Notes {
        input_real: slots.real,
        input_tree: slots.tree,
        input_asset: slots.asset,
        input_amount: slots.amount,
        input_blinding: slots.blinding,
        output_real: out.real,
        output_recipient: core::array::from_fn(|slot| Field::from(u64::from(to_recipient(slot)))),
        output_tree: out.tree,
        output_asset: out.asset,
        output_amount: out.amount,
        output_blinding: out.blinding,
        address_chain: field(&parts.address_chain),
        blinding: field(&parts.blinding),
    })
}

struct Slots {
    real: [Field; SLOTS],
    tree: [Field; SLOTS],
    asset: [Field; SLOTS],
    amount: [Field; SLOTS],
    blinding: [Field; SLOTS],
}

impl Slots {
    fn new(notes: &[BunkerNote]) -> Result<Self, String> {
        if notes.len() > SLOTS {
            return Err(format!("a bunker spend has at most {SLOTS} notes on each side"));
        }

        let assets = notes.iter().map(BunkerNote::asset_hash).collect::<Result<Vec<_>, _>>()?;
        let slot = |values: &dyn Fn(usize) -> Option<[u8; 32]>| -> [Field; SLOTS] {
            core::array::from_fn(|index| values(index).map_or(Field::from(0u8), |value| field(&value)))
        };

        Ok(Self {
            real: core::array::from_fn(|index| Field::from(u64::from(index < notes.len()))),
            tree: slot(&|index| notes.get(index).map(|note| number(u64::from(note.tree_id)))),
            asset: slot(&|index| assets.get(index).copied()),
            amount: slot(&|index| notes.get(index).map(|note| number(note.amount))),
            blinding: slot(&|index| notes.get(index).map(|note| note.blinding)),
        })
    }
}

/// The spend's notes, which `private_tx_hash` holds. A dummy or an address slot holds no note.
fn published_inputs(inputs: &[SppProofInputUtxo]) -> Result<Vec<BunkerNote>, String> {
    inputs
        .iter()
        .filter(|input| input.private_tx_input_hash() != [0; 32])
        .map(|input| {
            Ok(BunkerNote {
                mint: input.utxo.asset,
                amount: input.utxo.amount,
                blinding: input.utxo.blinding,
                tree_id: input.tree_id,
                hash: input.utxo_hash,
            })
        })
        .collect()
}

/// The spend's new notes. Every output that is not a dummy must be the owner's, or the one
/// output of a transfer to `recipient`, because the circuit proves it.
fn published_outputs(
    owner: &BunkerOwner,
    recipient: Option<&ShieldedAddress>,
    inputs: &SppProofInputs,
) -> Result<Vec<Output>, String> {
    let tree_id = inputs.output_tree_id;

    inputs
        .output_utxos
        .iter()
        .filter(|output| !output.is_dummy())
        .map(|output| {
            let hash = output.hash(tree_id).map_err(text)?;
            let note = BunkerNote::new(owner, output.asset, output.amount, output.blinding, tree_id)?;
            let to_recipient = recipient.is_some() && output.owner_address.as_ref() == recipient;

            match (note.hash == hash, to_recipient) {
                (true, _) => Ok(Output { note, to_recipient: false }),
                (false, true) => Ok(Output { note: BunkerNote { hash, ..note }, to_recipient: true }),
                (false, false) => Err("an output is neither the owner's note nor the transfer's".to_owned()),
            }
        })
        .collect()
}

/// What `private_tx_hash` holds besides the notes: the chain of the address slots' nullifiers,
/// and the last element, which the pool derives from the first nullifier and the transaction's
/// seed. The hash that they give must be the one that the pool proved.
struct TxHashParts {
    address_chain: [u8; 32],
    blinding: [u8; 32],
}

fn tx_hash_parts(spend: &RingSpend) -> Result<TxHashParts, String> {
    let inputs = &spend.proof_inputs;
    let first = inputs.input_utxos.first().ok_or("the spend has no input slot")?;
    let blinding = derive_private_tx_blinding(&first.nullifier, &inputs.blinding_seed).map_err(text)?;

    let input_hashes: Vec<[u8; 32]> = inputs.input_utxos.iter().map(SppProofInputUtxo::private_tx_input_hash).collect();
    let address_nullifiers: Vec<[u8; 32]> =
        inputs.input_utxos.iter().map(SppProofInputUtxo::private_tx_address_nullifier).collect();
    let output_hashes = inputs
        .output_utxos
        .iter()
        .map(|output| match output.is_dummy() {
            true => Ok([0; 32]),
            false => output.hash(inputs.output_tree_id).map_err(text),
        })
        .collect::<Result<Vec<_>, String>>()?;

    let hash = PrivateTxHash {
        input_hashes: &input_hashes,
        output_hashes: &output_hashes,
        address_nullifiers: Some(&address_nullifiers),
        blinding: &blinding,
    }
    .hash()
    .map_err(text)?;

    if hash != spend.private_tx_hash {
        return Err("the pool proved another private_tx_hash".to_owned());
    }

    let address_chain = create_nonzero_hash_chain_from_slice(&address_nullifiers).map_err(text)?;

    Ok(TxHashParts { address_chain, blinding })
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
