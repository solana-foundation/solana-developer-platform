//! The bunker's circuits and their inputs. A test or a local wallet proves natively, with the
//! circuits and keys that `xark build` and `xark setup` write under each circuit's `target/xark/`
//! (`just bunker-keys`). A browser proves the same inputs, as JSON, through xark-wasm.

use bunker_register::BunkerRegisterInputs;
use bunker_spend_large::BunkerSpendLargeInputs;
use bunker_spend_small::BunkerSpendSmallInputs;
use solana_address::Address;
use xark::prover::{circuit_at, CircuitProof, ProveInputs};
use xark::Field;

use super::field::field;
use super::owner::{check_point, check_signature, signature_for_circuit, BunkerOwner};
use super::witness::{SpendWitness, LARGE_TEXT, SMALL_TEXT};
use crate::text;

/// A Groth16 proof in the bytes that the program reads.
pub const PROOF_LEN: usize = 256;
/// Where `xark build` and `xark setup` write each circuit, under `<CIRCUITS>/<name>/target/xark/<name>`.
pub const CIRCUITS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../circuits");

/// One circuit's inputs.
pub enum CircuitInputs {
    Register(Box<BunkerRegisterInputs>),
    SpendSmall(Box<BunkerSpendSmallInputs>),
    SpendLarge(Box<BunkerSpendLargeInputs>),
}

impl CircuitInputs {
    /// The inputs of `owner`'s registration: its leaf holds the owner's key and the nullifier key
    /// of its derivation signature.
    pub fn registration(owner: &BunkerOwner) -> Result<Self, String> {
        Ok(Self::Register(Box::new(BunkerRegisterInputs {
            owner: owner.key().to_bytes().into(),
            derivation: owner.derivation_for_circuit().into(),
            leaf_hash: field(&owner.leaf()?),
        })))
    }

    /// The inputs of a spend that `owner` signed: `padded` is the signed text, and `signature` the
    /// wallet's signature of it, R then S little-endian.
    pub fn spend(owner: &Address, signature: &[u8; 64], padded: &[u8], witness: SpendWitness) -> Result<Self, String> {
        check_point(owner.as_array())?;
        check_signature(signature)?;

        let owner_key = owner.to_bytes().into();
        let signature = signature_for_circuit(signature).into();
        let SpendWitness { keys, notes, transfer, statement, .. } = witness;

        match padded.len() {
            SMALL_TEXT => Ok(Self::SpendSmall(Box::new(BunkerSpendSmallInputs {
                owner: owner_key,
                signature,
                text: text_words(padded)?,
                keys,
                notes,
                transfer,
                statement,
            }))),
            LARGE_TEXT => Ok(Self::SpendLarge(Box::new(BunkerSpendLargeInputs {
                owner: owner_key,
                signature,
                text: text_words(padded)?,
                keys,
                notes,
                transfer,
                statement,
            }))),
            len => Err(format!("a padded text has {SMALL_TEXT} or {LARGE_TEXT} bytes, not {len}")),
        }
    }

    /// The circuit's name, which names its directory and its artifacts.
    pub fn circuit(&self) -> &'static str {
        match self {
            Self::Register(_) => "bunker-register",
            Self::SpendSmall(_) => "bunker-spend-small",
            Self::SpendLarge(_) => "bunker-spend-large",
        }
    }

    /// The inputs as `xark prove --inputs` and xark-wasm's `encodeInputs` take them.
    pub fn to_json(&self) -> Result<String, String> {
        match self {
            Self::Register(inputs) => inputs.to_json(),
            Self::SpendSmall(inputs) => inputs.to_json(),
            Self::SpendLarge(inputs) => inputs.to_json(),
        }
    }

    /// The proof, in the bytes that the program reads.
    pub fn prove(self) -> Result<[u8; PROOF_LEN], String> {
        let circuit = circuit_at(artifacts(self.circuit()));
        let proof = match self {
            Self::Register(inputs) => prove_with(&circuit, *inputs),
            Self::SpendSmall(inputs) => prove_with(&circuit, *inputs),
            Self::SpendLarge(inputs) => prove_with(&circuit, *inputs),
        };

        solana_proof(proof?)
    }
}

/// The proof that `owner`'s leaf holds the owner's key and the nullifier key of its derivation
/// signature.
pub fn prove_registration(owner: &BunkerOwner) -> Result<[u8; PROOF_LEN], String> {
    CircuitInputs::registration(owner)?.prove()
}

/// The proof that `owner` signed `padded` with `signature`, as a wallet gives it, and owns every
/// note of the witness's spend but a transfer's to its recipient. `padded` is the text with a
/// transfer's values, which the circuit masks.
pub fn prove_spend(
    owner: &Address,
    signature: &[u8; 64],
    padded: &[u8],
    witness: SpendWitness,
) -> Result<[u8; PROOF_LEN], String> {
    CircuitInputs::spend(owner, signature, padded, witness)?.prove()
}

/// The directory of a circuit's build and keys.
pub fn artifacts(circuit: &str) -> String {
    format!("{CIRCUITS}/{circuit}/target/xark/{circuit}")
}

/// A proof as the browser's prover gives it, compressed, in the bytes that the program reads.
pub fn solana_proof_of(compressed: Vec<u8>) -> Result<[u8; PROOF_LEN], String> {
    solana_proof(CircuitProof { proof: compressed, public_inputs: Vec::new() })
}

fn prove_with(circuit: &xark::prover::Circuit, inputs: impl ProveInputs) -> Result<CircuitProof, String> {
    circuit.prove(inputs).map_err(text)
}

/// The text as SHA-512 reads it: big-endian 64-bit words.
fn text_words<const WORDS: usize>(padded: &[u8]) -> Result<[Field; WORDS], String> {
    let (words, []) = padded.as_chunks::<8>() else { return Err("the text is not whole words".to_owned()) };
    let words: Vec<Field> = words.iter().map(|word| Field::from(u64::from_be_bytes(*word))).collect();

    words.try_into().map_err(|_| "the text does not fill the circuit's words".to_owned())
}

fn solana_proof(proof: CircuitProof) -> Result<[u8; PROOF_LEN], String> {
    proof.to_solana_proof().map_err(text)?.try_into().map_err(|_| format!("a proof has {PROOF_LEN} bytes"))
}
