//! A bunker owner's private spend before the owner signs: the pool's spend of the shared PDA's
//! notes, and the text that the owner signs. The outputs balance the spend exactly, because the
//! transaction would give any change to an unmarked note, which the circuits refuse.
//!
//! The pool needs a real first input slot. A spend of no note, such as a shield, opens with an
//! address slot of the shared PDA instead: the pool proves that the address is new, and no note
//! moves. Unused slots are dummies, which hide the counts and add 0 to `private_tx_hash`.

use sdp_intents_bunker_text::RecentSlot;
use solana_address::Address;
use spr_client::{Rpc as _, SprIndexer};
use spr_interface::pda;
use spr_keypair::{PublicKey, ShieldedAddress};
use spr_transaction::instructions::transact::ConfidentialTransaction;
use spr_transaction::utxo::SppProofInputUtxo;
use spr_transaction::{Mint, ShieldedKeys as _, SppProofOutputUtxo, WalletUtxo};

use super::notes::{output, BunkerNote, Records};
use super::owner::BunkerOwner;
use super::program::shared_owner;
use crate::ring::{after_indexer, Deposit, RingDraft, RingSpend, Withdrawal};

/// What a spend does with one owner's notes. `outputs` are the owner's new notes, and `payee` a
/// transfer's note to another owner.
pub struct SpendPlan<'a> {
    pub owner: &'a BunkerOwner,
    pub notes: &'a [BunkerNote],
    pub withdrawals: &'a [Withdrawal],
    pub deposits: &'a [Deposit],
    pub outputs: &'a [(Mint, u64)],
    pub payee: Option<&'a Payee>,
    /// The Solana account that pays the transaction, such as the local wallet.
    pub payer: Address,
    pub tree_id: u16,
    /// The time after which the pool refuses the spend, in Unix seconds. The owner's text names it.
    pub expiry: u64,
}

impl SpendPlan<'_> {
    /// The spend, with each note's position in its tree from `indexer`.
    pub fn draft(&self, indexer: &SprIndexer) -> Result<RingDraft, String> {
        let inputs = after_indexer(|| self.inputs(indexer))?;
        let addresses = match inputs.is_empty() {
            true => {
                vec![SppProofInputUtxo::new_address(PublicKey::from_pda(&shared_owner()), random_seed(), self.tree_id)
                    .map_err(text)?]
            }
            false => Vec::new(),
        };
        let mut transaction = ConfidentialTransaction::new_with_addresses(inputs, addresses, self.payer)
            .and_then(|transaction| transaction.with_output_tree_id(self.tree_id))
            .map_err(text)?;

        let mut legs = Vec::new();
        for withdrawal in self.withdrawals {
            legs.push(withdrawal.add_to(&mut transaction)?);
        }
        for deposit in self.deposits {
            legs.push(deposit.add_to(&mut transaction)?);
        }
        if let Some(payee) = self.payee {
            transaction.add_output_utxo(payee.output()).map_err(text)?;
        }
        for (mint, amount) in self.outputs {
            transaction.add_output_utxo(output(self.owner, *mint, *amount)?).map_err(text)?;
        }

        let keys = self.owner.shielded_keys()?;
        let proof_inputs = transaction
            .finalize(&keys.address().map_err(text)?)
            .map(|finalized| finalized.with_expiry_unix_ts(self.expiry))
            .and_then(|finalized| finalized.encrypt_with_keys(&keys))
            .map_err(text)?;

        Ok(RingDraft::from_parts(proof_inputs, legs, self.payer, pda::tree(self.tree_id)))
    }

    /// The notes as inputs, each with its position in its tree from `indexer`.
    fn inputs(&self, indexer: &SprIndexer) -> Result<Vec<WalletUtxo>, String> {
        let leaves: Vec<[u8; 32]> = self.notes.iter().map(|note| note.hash).collect();
        let proofs = match leaves.is_empty() {
            true => Vec::new(),
            false => indexer.get_merkle_proofs(pda::tree(self.tree_id), leaves, None).map_err(text)?.proofs,
        };

        self.notes
            .iter()
            .map(|note| {
                let proof = proofs.iter().find(|proof| proof.leaf == note.hash);
                let leaf_index = proof.map(|proof| proof.leaf_index).ok_or("the indexer holds no proof of a note")?;
                note.input(self.owner, leaf_index)
            })
            .collect()
    }

    /// Proves `draft` with the owner's nullifier secret.
    pub fn prove(
        &self,
        draft: RingDraft,
        ring_data_hash: [u8; 32],
        indexer: &SprIndexer,
        prover: &str,
    ) -> Result<RingSpend, String> {
        draft.prove(&self.owner.nullifier_key(), ring_data_hash, indexer, prover)
    }
}

/// A transfer's note to another owner of the pool, at the address that the owner registered.
pub struct Payee {
    pub address: ShieldedAddress,
    pub mint: Mint,
    pub amount: u64,
}

impl Payee {
    fn output(&self) -> SppProofOutputUtxo {
        SppProofOutputUtxo {
            asset: self.mint,
            amount: self.amount,
            owner_address: Some(self.address),
            ..SppProofOutputUtxo::default()
        }
    }

    /// The recipient's Solana key, which the text names.
    pub fn recipient(&self) -> Result<Address, String> {
        self.address.solana_address().map_err(text)
    }

    /// The transfer's text: as the owner signs it, with the values, and as the program renders
    /// it, with the values masked.
    pub fn texts(&self, cluster: &str, expiry: u64, recent: &RecentSlot) -> Result<TransferTexts, String> {
        let recipient = sdp_intents_spec::Address(self.recipient()?.to_bytes());
        let mint = sdp_intents_spec::Address(self.mint.asset.to_bytes());
        let values = sdp_intents_bunker_text::TransferValues { amount: self.amount, mint: &mint };

        Ok(TransferTexts {
            signed: sdp_intents_bunker_text::bunker_transfer_text(Some(values), &recipient, cluster, expiry, recent),
            public: sdp_intents_bunker_text::bunker_transfer_text(None, &recipient, cluster, expiry, recent),
        })
    }
}

pub struct TransferTexts {
    pub signed: String,
    pub public: String,
}

/// The `private` argument of a private instruction: the spend circuit's proof, the user tree's
/// root that it holds for, and the recovery records.
pub fn private_arg(proof: &[u8; 256], users_root: &[u8; 32], records: &Records) -> Vec<u8> {
    [&proof[..], users_root, &records.concat()].concat()
}

/// The text of a `shield_private`, as `programs/private-earn/src/instructions/shield_private.rs` renders it.
pub struct ShieldText<'a> {
    pub amount: u64,
    pub decimals: u8,
    pub mint: &'a Address,
    pub depositor: &'a Address,
    pub cluster: &'a str,
    pub expiry: u64,
    pub recent: RecentSlot,
}

impl ShieldText<'_> {
    pub fn render(&self) -> String {
        let address = |address: &Address| sdp_intents_render::base58(&sdp_intents_spec::Address(address.to_bytes()));

        format!(
            "shield {} of {} from {}{}",
            sdp_intents_render::with_decimals(self.amount.to_string(), Some(self.decimals)),
            address(self.mint),
            address(self.depositor),
            sdp_intents_bunker_text::bunker_private_suffix(self.cluster, self.expiry, &self.recent)
        )
    }
}

/// The text of an `execute_private`: the inner intent's text, as the registry renders it, the
/// float's rounding, then the private suffix with the check's expiry.
pub fn execute_text(intent_text: &str, cluster: &str, expires_at: u64, recent: &RecentSlot) -> String {
    let suffix = sdp_intents_bunker_text::bunker_private_suffix(cluster, expires_at, recent);

    format!("{intent_text}{}{suffix}", sdp_intents_bunker_text::BUNKER_FLOAT_NOTE)
}

/// A fresh seed of an address slot, below the field's modulus.
fn random_seed() -> [u8; 32] {
    let mut seed: [u8; 32] = solana_signer::Signer::pubkey(&solana_keypair::Keypair::new()).to_bytes();
    if let Some(top) = seed.first_mut() {
        *top = 0;
    }

    seed
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
