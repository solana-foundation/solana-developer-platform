//! Test vectors for the bunker's circuits. Every hash comes from the pool's own SDK or from
//! `solana-poseidon`, the crate of the `sol_poseidon` syscall, so a circuit that accepts them
//! computes what the pool and a program compute.

use ed25519_dalek::{Signer, SigningKey};
use solana_address::Address;
use solana_poseidon::{Endianness, Parameters, hashv};
use spr_hasher::primitives::{hash_bytes, right_align};
use spr_instruction::PrivateTxHash;
use spr_keypair::{NullifierKey, PublicKey};
use spr_transaction::utxo::Utxo;
use spr_transaction::{Data, Mint};
use xark::Field;
use xark_ed25519::scalar_le_to_be;

use bunker_gadgets::notes::{LEAF_TAG, MARK_TAG, Notes, RECOVERY_TAG};
use bunker_gadgets::statement::{Keys, Statement};
use bunker_gadgets::transfer::Transfer;
use bunker_gadgets::tree::DEPTH;

const SECRET_TAG: u64 = 0x424e_4b53;
const UTXO_TREE: u16 = 1;
pub const USDC: [u8; 32] = [3; 32];
/// The shared PDA that owns every bunker owner's notes.
pub const SHARED_PDA: [u8; 32] = [9; 32];

pub fn poseidon(inputs: &[[u8; 32]]) -> [u8; 32] {
    let slices: Vec<&[u8]> = inputs.iter().map(|input| input.as_slice()).collect();

    hashv(Parameters::Bn254X5, Endianness::BigEndian, &slices).unwrap().to_bytes()
}

pub fn number(value: u64) -> [u8; 32] {
    right_align(&value.to_be_bytes())
}

pub fn field(be: [u8; 32]) -> Field {
    Field::from_be_bytes(&be)
}

/// An owner's wallet: an Ed25519 key that signs as Solflare does.
pub struct Wallet {
    key: SigningKey,
}

impl Wallet {
    pub fn new(seed: u8) -> Self {
        Self { key: SigningKey::from_bytes(&[seed; 32]) }
    }

    pub fn public_key(&self) -> [u8; 32] {
        self.key.verifying_key().to_bytes()
    }

    pub fn words(&self) -> [u64; 4] {
        let key = self.public_key();
        core::array::from_fn(|i| u64::from_be_bytes(key[8 * i..8 * i + 8].try_into().unwrap()))
    }

    /// The signature as a circuit takes it: R, then S big-endian.
    pub fn sign(&self, message: &[u8]) -> [u8; 64] {
        let raw = self.key.sign(message).to_bytes();
        let mut signature = [0u8; 64];
        signature[..32].copy_from_slice(&raw[..32]);
        signature[32..].copy_from_slice(&scalar_le_to_be(&raw[32..].try_into().unwrap()));

        signature
    }

    /// The Privacy Rings derivation message, which the registration signs.
    pub fn derivation_message(&self) -> Vec<u8> {
        let domain: [u8; 32] = [
            0x1d, 0x32, 0xa8, 0x85, 0x33, 0xaf, 0x12, 0xd3, 0x5e, 0x5a, 0xc6, 0xfc, 0xe8, 0x17, 0xa4, 0xcb, 0x81, 0x0b,
            0xcc, 0x41, 0x15, 0x38, 0x6b, 0x14, 0xa7, 0x8e, 0x8b, 0x2e, 0xf0, 0x9d, 0x86, 0x4c,
        ];
        let payload = b"TSPP/derive/v1";

        [&[0xff][..], b"solana offchain", &[0], &domain, &[0, 1], &self.public_key(), &[14, 0], payload].concat()
    }

    /// The nullifier secret of the derivation signature, as the registration derives it.
    pub fn secret(&self) -> [u8; 31] {
        let raw = self.key.sign(&self.derivation_message()).to_bytes();
        let r: [u64; 4] = core::array::from_fn(|i| u64::from_be_bytes(raw[8 * i..8 * i + 8].try_into().unwrap()));
        let s = limbs86(raw[32..].try_into().unwrap());
        let digest = poseidon(&[
            number(SECRET_TAG),
            number(r[0]),
            number(r[1]),
            number(r[2]),
            number(r[3]),
            right_align(&s[0].to_be_bytes()),
            right_align(&s[1].to_be_bytes()),
            right_align(&s[2].to_be_bytes()),
        ]);

        digest[1..].try_into().unwrap()
    }

    pub fn nullifier_pk(&self) -> [u8; 32] {
        NullifierKey::from_secret(self.secret()).pubkey().unwrap()
    }

    pub fn leaf(&self) -> [u8; 32] {
        let [w0, w1, w2, w3] = self.words();
        poseidon(&[number(LEAF_TAG), number(w0), number(w1), number(w2), number(w3), self.nullifier_pk()])
    }

    pub fn mark(&self) -> [u8; 32] {
        let [w0, w1, w2, w3] = self.words();
        poseidon(&[number(MARK_TAG), number(w0), number(w1), number(w2), number(w3), self.nullifier_pk()])
    }
}

/// The 3 x 86-bit little-endian limbs of a little-endian scalar.
fn limbs86(le: [u8; 32]) -> [u128; 3] {
    let bit = |n: usize| if n < 256 { u128::from((le[n / 8] >> (n % 8)) & 1) } else { 0 };
    core::array::from_fn(|limb| (0..86).fold(0u128, |acc, i| acc | bit(86 * limb + i) << i))
}

/// A user tree with the registered leaves at indexes 0, 1, and so on.
pub struct Tree {
    leaves: Vec<[u8; 32]>,
}

impl Tree {
    pub fn new(leaves: Vec<[u8; 32]>) -> Self {
        Self { leaves }
    }

    pub fn root(&self) -> [u8; 32] {
        self.levels().last().unwrap()[0]
    }

    /// The siblings and index bits of the leaf at `index`.
    pub fn path(&self, index: usize) -> ([[u8; 32]; DEPTH], [u64; DEPTH]) {
        let levels = self.levels();
        let siblings = core::array::from_fn(|level| {
            let sibling = (index >> level) ^ 1;
            levels[level].get(sibling).copied().unwrap_or(zeros()[level])
        });

        (siblings, core::array::from_fn(|level| ((index >> level) & 1) as u64))
    }

    fn levels(&self) -> Vec<Vec<[u8; 32]>> {
        let zeros = zeros();
        let mut levels = vec![self.leaves.clone()];
        for level in 0..DEPTH {
            let below = &levels[level];
            let above = (0..below.len().div_ceil(2).max(1))
                .map(|i| {
                    let left = below.get(2 * i).copied().unwrap_or(zeros[level]);
                    let right = below.get(2 * i + 1).copied().unwrap_or(zeros[level]);
                    poseidon(&[left, right])
                })
                .collect();
            levels.push(above);
        }

        levels
    }
}

/// The hash of an empty subtree at each level.
fn zeros() -> [[u8; 32]; DEPTH] {
    let mut zeros = [[0u8; 32]; DEPTH];
    for level in 1..DEPTH {
        zeros[level] = poseidon(&[zeros[level - 1], zeros[level - 1]]);
    }

    zeros
}

/// One note of a spend: whose it is, and what it holds. `recipient` is the key of another owner,
/// whose note has no mark; `None` is the shared PDA's.
#[derive(Clone, Copy)]
pub struct Note {
    pub recipient: Option<[u8; 32]>,
    pub mark: [u8; 32],
    pub nullifier_pk: [u8; 32],
    pub amount: u64,
    pub blinding: u64,
}

impl Note {
    pub fn of(wallet: &Wallet, amount: u64, blinding: u64) -> Self {
        Self { recipient: None, mark: wallet.mark(), nullifier_pk: wallet.nullifier_pk(), amount, blinding }
    }

    /// A note that a transfer pays to `wallet`'s own key.
    pub fn to(wallet: &Wallet, amount: u64, blinding: u64) -> Self {
        let recipient = Some(wallet.public_key());

        Self { recipient, mark: [0; 32], nullifier_pk: wallet.nullifier_pk(), amount, blinding }
    }

    fn owner(&self) -> PublicKey {
        match self.recipient {
            Some(key) => PublicKey::from_ed25519(&key),
            None => PublicKey::from_pda(&Address::new_from_array(SHARED_PDA)),
        }
    }

    pub fn owner_hash(&self) -> [u8; 32] {
        spr_keypair::hash::owner_hash(&self.owner(), &self.nullifier_pk).unwrap()
    }

    pub fn hash(&self) -> [u8; 32] {
        let utxo = Utxo {
            owner: self.owner(),
            asset: Mint { asset: Address::new_from_array(USDC), asset_id: 1 },
            amount: self.amount,
            blinding: number(self.blinding),
            ring_program_id: None,
            data: Data::default(),
        };

        utxo.hash(&self.nullifier_pk, &self.mark, &[0u8; 32], UTXO_TREE).unwrap()
    }
}

/// A spend's witness and statement.
pub struct Spend {
    pub keys: Keys,
    pub notes: Notes,
    pub transfer: Transfer,
    pub statement: Statement,
}

/// The spend of `inputs` into `outputs` by `wallet`, registered at `index` of `tree`, for the text
/// whose commitment is `text_commitment`. An output that `Note::to` made is a transfer's, and the
/// statement names its owner.
pub fn spend(
    wallet: &Wallet,
    tree: &Tree,
    index: usize,
    inputs: &[Note],
    outputs: &[Note],
    text_commitment: [u8; 32],
) -> Spend {
    let paid = outputs.iter().find(|note| note.recipient.is_some());
    let recipient_owner_hash = paid.map_or([0; 32], Note::owner_hash);
    let transfer = paid.map_or_else(no_transfer, |note| transfer(note.amount, &USDC));

    spend_naming(wallet, tree, index, inputs, outputs, text_commitment, recipient_owner_hash, transfer)
}

/// [`spend`], with the recipient and the transfer's values as given, so a test can name others.
#[allow(clippy::too_many_arguments)]
pub fn spend_naming(
    wallet: &Wallet,
    tree: &Tree,
    index: usize,
    inputs: &[Note],
    outputs: &[Note],
    text_commitment: [u8; 32],
    recipient_owner_hash: [u8; 32],
    transfer: Transfer,
) -> Spend {
    let identity = PublicKey::from_pda(&Address::new_from_array(SHARED_PDA)).owner_proof_input_hash().unwrap();
    let secret = right_align(&wallet.secret());
    let input_hashes: Vec<[u8; 32]> = inputs.iter().map(Note::hash).collect();
    let output_hashes: Vec<[u8; 32]> = outputs.iter().map(Note::hash).collect();
    let blinding = number(99);
    let private_tx_hash = PrivateTxHash::new(&input_hashes, &output_hashes, &blinding).hash().unwrap();

    let asset_hash = hash_bytes(&USDC).unwrap();
    let hashes = &output_hashes;
    let records: Vec<[u8; 32]> = (0..4)
        .flat_map(|slot| {
            let values = outputs.get(slot).map(|note| [asset_hash, number(note.amount), number(note.blinding)]);
            (0..3u64).map(move |part| match values {
                Some(values) => {
                    let pad = poseidon(&[number(RECOVERY_TAG), secret, hashes[slot], number(part)]);
                    add(values[part as usize], pad)
                }
                None => [0u8; 32],
            })
        })
        .collect();
    let recovery_hash = poseidon(&records);

    let (siblings, index_bits) = tree.path(index);
    let slot = |notes: &[Note], value: &dyn Fn(&Note) -> [u8; 32]| -> [Field; 4] {
        core::array::from_fn(|i| notes.get(i).map_or(Field::from(0u8), |note| field(value(note))))
    };
    let real = |notes: &[Note]| -> [Field; 4] { core::array::from_fn(|i| Field::from(u64::from(i < notes.len()))) };
    let asset = field(asset_hash);
    let assets = |notes: &[Note]| -> [Field; 4] {
        core::array::from_fn(|i| if i < notes.len() { asset } else { Field::from(0u8) })
    };

    let recipient_slots = |notes: &[Note]| -> [Field; 4] {
        core::array::from_fn(|i| Field::from(u64::from(notes.get(i).is_some_and(|note| note.recipient.is_some()))))
    };

    Spend {
        transfer,
        keys: Keys { secret: field(secret), siblings: siblings.map(field), index_bits: index_bits.map(Field::from) },
        notes: Notes {
            input_real: real(inputs),
            input_tree: slot(inputs, &|_| number(u64::from(UTXO_TREE))),
            input_asset: assets(inputs),
            input_amount: slot(inputs, &|note| number(note.amount)),
            input_blinding: slot(inputs, &|note| number(note.blinding)),
            output_real: real(outputs),
            output_recipient: recipient_slots(outputs),
            output_tree: slot(outputs, &|_| number(u64::from(UTXO_TREE))),
            output_asset: assets(outputs),
            output_amount: slot(outputs, &|note| number(note.amount)),
            output_blinding: slot(outputs, &|note| number(note.blinding)),
            address_chain: Field::from(0u8),
            blinding: field(blinding),
        },
        statement: Statement {
            text_commitment: field(text_commitment),
            private_tx_hash: field(private_tx_hash),
            users_root: field(tree.root()),
            identity: field(identity),
            recovery_hash: field(recovery_hash),
            recipient_owner_hash: field(recipient_owner_hash),
        },
    }
}

/// The values that a transfer of `amount` base units of `mint` names.
pub fn transfer(amount: u64, mint: &[u8; 32]) -> Transfer {
    Transfer {
        amount_digits: decimal_digits(amount).map(Field::from),
        mint: mint.map(|byte| Field::from(u64::from(byte))),
        mint_digits: base58_digits(mint).map(Field::from),
    }
}

/// What a spend that names no transfer passes.
pub fn no_transfer() -> Transfer {
    Transfer {
        amount_digits: [Field::from(0u8); 20],
        mint: [Field::from(0u8); 32],
        mint_digits: [Field::from(0u8); 44],
    }
}

/// The 20 decimal digits of `amount`, most significant first.
pub fn decimal_digits(amount: u64) -> [u64; 20] {
    core::array::from_fn(|i| amount / 10u64.pow(19 - i as u32) % 10)
}

/// The 44 base58 digits of 32 bytes as one number, most significant first.
pub fn base58_digits(bytes: &[u8; 32]) -> [u64; 44] {
    let mut number = bytes.to_vec();
    let mut digits = [0u64; 44];
    for digit in digits.iter_mut().rev() {
        let mut remainder = 0u32;
        for byte in number.iter_mut() {
            let value = remainder * 256 + u32::from(*byte);
            *byte = (value / 58) as u8;
            remainder = value % 58;
        }
        *digit = u64::from(remainder);
    }

    digits
}

/// A transfer's text, as the owner signs it and as the program renders it with the mask: `send `,
/// the amount, ` base units of `, the mint, ` to `, then `rest`.
pub fn transfer_texts(amount: u64, mint: &[u8; 32], rest: &str) -> (String, String) {
    let mint = bs58::encode(mint).into_string();
    let signed = format!("send {amount:>20} base units of {mint:>44} to {rest}");
    let public = format!("send {} base units of {} to {rest}", "*".repeat(20), "*".repeat(44));

    (signed, public)
}

/// `a + b` in the field, as the circuit adds a pad.
fn add(a: [u8; 32], b: [u8; 32]) -> [u8; 32] {
    let sum = Field::from_be_bytes(&a) + Field::from_be_bytes(&b);
    let decimal = sum.to_decimal();
    let mut be = [0u8; 32];
    let mut value: Vec<u8> = decimal.bytes().map(|digit| digit - b'0').collect();
    for byte in be.iter_mut().rev() {
        let mut remainder = 0u32;
        for digit in value.iter_mut() {
            let current = remainder * 10 + u32::from(*digit);
            *digit = (current / 256) as u8;
            remainder = current % 256;
        }
        *byte = remainder as u8;
    }

    be
}

/// The text padded with spaces to `words` words, and as the words that SHA-512 reads.
pub fn text_words<const WORDS: usize>(text: &str) -> (Vec<u8>, [u64; WORDS]) {
    let mut bytes = text.as_bytes().to_vec();
    assert!(bytes.len() <= 8 * WORDS);
    bytes.resize(8 * WORDS, b' ');
    let words = core::array::from_fn(|i| u64::from_be_bytes(bytes[8 * i..8 * i + 8].try_into().unwrap()));

    (bytes, words)
}

/// What a program computes with `sol_poseidon`: 24-byte elements after 8 zero bytes, folded 12,
/// then the result and up to 11 more.
pub fn text_commitment(text: &[u8]) -> [u8; 32] {
    let elements: Vec<[u8; 32]> =
        text.chunks(24).map(|chunk| core::array::from_fn(|i| if i < 8 { 0 } else { chunk[i - 8] })).collect();
    let (first, rest) = elements.split_at(12);

    rest.chunks(11).fold(poseidon(first), |commitment, chunk| poseidon(&[&[commitment][..], chunk].concat()))
}

/// Prover inputs for `xark prove`, as JSON: decimal fields, and `0x` hex for a key or signature.
pub mod json {
    use bunker_gadgets::notes::Notes;
    use bunker_gadgets::statement::{Keys, Statement};
    use bunker_gadgets::transfer::Transfer;
    use xark::Field;

    use super::{Note, Tree, Wallet, spend, text_commitment, text_words};

    /// Writes the inputs of a spend circuit of `WORDS` words to `target/inputs.json`, and the
    /// padded `text` to `target/text.txt`. Alice signs `text`, and spends one note into another.
    pub fn write_spend_inputs<const WORDS: usize>(text: &str) {
        let alice = Wallet::new(7);
        let (padded, words) = text_words::<WORDS>(text);
        let tree = Tree::new(vec![alice.leaf()]);
        let spend =
            spend(&alice, &tree, 0, &[Note::of(&alice, 100, 1)], &[Note::of(&alice, 60, 2)], text_commitment(&padded));
        let inputs = format!(
            r#"{{"owner":{},"signature":{},"text":{},"keys":{},"notes":{},"transfer":{},"statement":{}}}"#,
            hex(&alice.public_key()),
            hex(&alice.sign(&padded)),
            self::words(&words),
            keys(&spend.keys),
            notes(&spend.notes),
            transfer(&spend.transfer),
            statement(&spend.statement),
        );

        std::fs::write("target/inputs.json", inputs).unwrap();
        std::fs::write("target/text.txt", &padded).unwrap();
    }

    pub fn hex(bytes: &[u8]) -> String {
        format!("\"0x{}\"", bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    pub fn field(value: Field) -> String {
        format!("\"{}\"", value.to_decimal())
    }

    pub fn list(values: &[Field]) -> String {
        format!("[{}]", values.iter().map(|value| field(*value)).collect::<Vec<_>>().join(","))
    }

    pub fn words(words: &[u64]) -> String {
        format!("[{}]", words.iter().map(|word| format!("\"{word}\"")).collect::<Vec<_>>().join(","))
    }

    pub fn keys(keys: &Keys) -> String {
        format!(
            r#"{{"secret":{},"siblings":{},"index_bits":{}}}"#,
            field(keys.secret),
            list(&keys.siblings),
            list(&keys.index_bits)
        )
    }

    pub fn notes(notes: &Notes) -> String {
        format!(
            r#"{{"input_real":{},"input_tree":{},"input_asset":{},"input_amount":{},"input_blinding":{},"output_real":{},"output_recipient":{},"output_tree":{},"output_asset":{},"output_amount":{},"output_blinding":{},"address_chain":{},"blinding":{}}}"#,
            list(&notes.input_real),
            list(&notes.input_tree),
            list(&notes.input_asset),
            list(&notes.input_amount),
            list(&notes.input_blinding),
            list(&notes.output_real),
            list(&notes.output_recipient),
            list(&notes.output_tree),
            list(&notes.output_asset),
            list(&notes.output_amount),
            list(&notes.output_blinding),
            field(notes.address_chain),
            field(notes.blinding),
        )
    }

    pub fn statement(statement: &Statement) -> String {
        format!(
            r#"{{"text_commitment":{},"private_tx_hash":{},"users_root":{},"identity":{},"recovery_hash":{},"recipient_owner_hash":{}}}"#,
            field(statement.text_commitment),
            field(statement.private_tx_hash),
            field(statement.users_root),
            field(statement.identity),
            field(statement.recovery_hash),
            field(statement.recipient_owner_hash),
        )
    }

    pub fn transfer(transfer: &Transfer) -> String {
        format!(
            r#"{{"amount_digits":{},"mint":{},"mint_digits":{}}}"#,
            list(&transfer.amount_digits),
            list(&transfer.mint),
            list(&transfer.mint_digits),
        )
    }
}
