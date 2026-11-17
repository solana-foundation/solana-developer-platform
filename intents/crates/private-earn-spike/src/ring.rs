//! A `ring_transact` spend for the program's ring, on the `ConfidentialRingEddsa` rail. The SDK's
//! `Submission` builds only the default ring's `transact`, so this follows Zolana's ring test
//! harness (`program-tests/test-utils/src/ring/ring_transact.rs`): the transaction is the default
//! ring's, then the discriminator becomes `RING_TRANSACT`, and the ring's prover proves it.
//!
//! The spend withdraws to the program's buffer, and deposits from the buffer into a note of the
//! spender. Its notes stay in the default ring, so the owner spends them without the program.

use std::time::{Duration, Instant};

use solana_address::Address;
use solana_instruction::AccountMeta;
use spr_client::{
    attach_input_proofs, input_utxos_from_nullifiers, ProofAuthority, ProofCompressed, ProverClient, ProverExt as _,
    RingTransferProver, Shape, SprIndexer, WitnessReader as _,
};
use spr_interface::instruction::instruction_data::transact::{CircuitId, TransactIxData};
use spr_interface::instruction::tag::RING_TRANSACT;
use spr_interface::{pda, N_PUBLIC_SLOTS};
use spr_keypair::ShieldedKeypair;
use spr_program::instruction::{RingTransact, TransactInterfaceTransferAccounts, TransactSplDepositAccounts};
use spr_transaction::instructions::transact::{ConfidentialTransaction, SppProofInputs};
use spr_transaction::{Mint, WalletUtxo};

use crate::program::PROGRAM;

/// `payer`, `output_tree`, the pool, the System program, and the ring's config.
const FIXED_ACCOUNTS: usize = 5;
/// An SPL leg's accounts: a withdrawal's CPI authority, or a deposit's token authority, then the
/// mint, the SPL interface, the token account, and the token program.
const SPL_LEG_ACCOUNTS: usize = 5;

/// A spend before its proof: what it does, and the accounts that it will pass to the pool.
pub struct RingDraft {
    proof_inputs: SppProofInputs,
    legs: Vec<TransactInterfaceTransferAccounts>,
    payer: Address,
    tree: Address,
}

/// The pool's accounts and data of a proved spend. The data has no tag; the program adds it.
/// `proof_inputs` holds the notes as the pool proved them.
pub struct RingSpend {
    pub accounts: Vec<AccountMeta>,
    pub data: Vec<u8>,
    pub proof_inputs: SppProofInputs,
    pub private_tx_hash: [u8; 32],
}

/// A spend's public withdrawal, to `recipient`'s associated token account.
pub struct Withdrawal {
    pub mint: Address,
    pub amount: u64,
    pub recipient: Address,
    pub token_program: Address,
}

/// A spend's public deposit, from `authority`'s associated token account into a note of the
/// spender. `asset_id` is the id that the pool registered for the mint.
pub struct Deposit {
    pub mint: Address,
    pub asset_id: u64,
    pub amount: u64,
    pub authority: Address,
    pub token_program: Address,
}

impl RingDraft {
    /// Spends `notes` of `keypair`, whose Solana key `owner` signs and pays, makes the withdrawal,
    /// then the deposit. The deposit and any change come back to the owner as notes.
    pub fn new(
        keypair: &ShieldedKeypair,
        owner: Address,
        notes: Vec<WalletUtxo>,
        withdrawal: &Withdrawal,
        deposit: &Deposit,
    ) -> Result<Self, String> {
        let trees: Vec<u16> = notes.iter().map(|note| note.tree_id).collect();
        let tree = match trees.as_slice() {
            [first, rest @ ..] if rest.iter().all(|tree| tree == first) => pda::tree(*first),
            _ => return Err("the notes must come from one tree".to_owned()),
        };

        let mut transaction = ConfidentialTransaction::new(notes, owner).map_err(text)?;
        let legs = vec![withdrawal.add_to(&mut transaction)?, deposit.add_to(&mut transaction)?];
        let proof_inputs = transaction.encrypt(keypair).map_err(text)?;

        Ok(Self { proof_inputs, legs, payer: owner, tree })
    }

    /// A spend that `payer` pays, of notes in `tree`, with `legs` in the order that the
    /// transaction added them.
    pub fn from_parts(
        proof_inputs: SppProofInputs,
        legs: Vec<TransactInterfaceTransferAccounts>,
        payer: Address,
        tree: Address,
    ) -> Self {
        Self { proof_inputs, legs, payer, tree }
    }

    /// The time after which the pool refuses the spend, in Unix seconds.
    pub fn expiry(&self) -> u64 {
        self.proof_inputs.external_data.expiry_unix_ts
    }

    /// How many accounts the spend passes to the pool, which the action hash covers.
    pub fn pool_accounts(&self) -> Result<u8, String> {
        let shape = self.proof_inputs.check_shape().map_err(text)?;
        let signers = self.proof_inputs.owner_signer_pubkeys().map_err(text)?.len();
        let legs = SPL_LEG_ACCOUNTS.checked_mul(self.legs.len()).ok_or("overflow")?;
        let count = [FIXED_ACCOUNTS, 1, shape.n_inputs(), signers, legs].iter().sum::<usize>();

        u8::try_from(count).map_err(text)
    }

    /// Binds the spend to `ring_data_hash`, proves it through `prover`, and lays out its accounts.
    /// `authority` holds the nullifier secret of the notes.
    pub fn prove(
        mut self,
        authority: &impl ProofAuthority,
        ring_data_hash: [u8; 32],
        indexer: &SprIndexer,
        prover: &str,
    ) -> Result<RingSpend, String> {
        let pool_accounts = usize::from(self.pool_accounts()?);
        self.proof_inputs.external_data.instruction_discriminator = RING_TRANSACT;
        self.proof_inputs.external_data.ring_data_hash = Some(ring_data_hash);

        let data = self.prove_data(authority, indexer, prover)?;
        let owner_signers = self.proof_inputs.owner_signer_pubkeys().map_err(text)?;
        let instruction = RingTransact {
            payer: self.payer,
            input_trees: vec![self.tree],
            output_tree: self.tree,
            ring_program_id: PROGRAM,
            owner_signers,
            interface_transfer_accounts: self.legs,
            data: data.clone(),
        }
        .instruction();

        if instruction.accounts.len() != pool_accounts {
            return Err(format!("the spend passes {} accounts, not {pool_accounts}", instruction.accounts.len()));
        }

        Ok(RingSpend {
            accounts: instruction.accounts,
            data: data.serialize().map_err(text)?,
            proof_inputs: self.proof_inputs,
            private_tx_hash: data.private_tx_hash,
        })
    }

    fn prove_data(
        &self,
        authority: &impl ProofAuthority,
        indexer: &SprIndexer,
        prover: &str,
    ) -> Result<TransactIxData, String> {
        let inputs = &self.proof_inputs;
        let tx_shape = inputs.check_shape().map_err(text)?;
        let shape = Shape::new(tx_shape.n_inputs(), tx_shape.n_outputs());
        let witnesses = after_indexer(|| indexer.transaction_proofs(&inputs.input_utxos, None).map_err(text))?;
        let input_utxos =
            attach_input_proofs(inputs.input_utxos.clone(), &witnesses.spend_proofs, &witnesses.dummy_nullifier_proofs)
                .map_err(text)?;

        let mut result = RingTransferProver {
            inputs: input_utxos,
            outputs: inputs.output_utxos.clone(),
            blinding_seed: inputs.blinding_seed,
            output_tree_id: inputs.output_tree_id,
            external_data: inputs.external_data.clone(),
            public_transfers: inputs.public_transfers().map_err(text)?,
            signer_pk_hashes: inputs.signer_pk_hashes(shape.signer_width()).map_err(text)?,
            allow_dummy_inputs: true,
            ring_program_id: Some(PROGRAM),
            shape,
        }
        .build()
        .map_err(text)?;
        authority.complete_inputs(&mut result.inputs.inputs).map_err(text)?;

        let proof = ProverClient::new(prover.to_owned()).prove_transfer_ring(&result.inputs).map_err(text)?;
        let external = &inputs.external_data;
        let circuit = CircuitId::ConfidentialRingEddsa(
            u8::try_from(shape.n_inputs()).map_err(text)?,
            u8::try_from(shape.n_outputs()).map_err(text)?,
            u8::try_from(N_PUBLIC_SLOTS).map_err(text)?,
        );

        Ok(TransactIxData {
            proof: ProofCompressed::try_from(proof).map_err(text)?.to_transact_proof(),
            expiry_unix_ts: external.expiry_unix_ts,
            private_tx_hash: result.private_tx_hash,
            circuit,
            inputs: input_utxos_from_nullifiers(&result.nullifiers, &result.input_tree_indexes).map_err(text)?,
            tree_contexts: result.tree_contexts,
            interface_transfers: external
                .interface_transfers
                .iter()
                .map(|transfer| transfer.interface_transfer())
                .collect(),
            data_hash: external.data_hash,
            ring_data_hash: external.ring_data_hash,
            tx_viewing_pk: external.tx_viewing_pk,
            salt: external.salt,
            outputs: external.outputs.clone(),
            messages: external.messages.clone(),
        })
    }
}

/// How long a read waits for the indexer to reach the chain.
const INDEXER_WAIT: Duration = Duration::from_secs(30);

/// Runs `read` again while the indexer lags the chain, for up to [`INDEXER_WAIT`]: a note that
/// just landed has no proof yet, and a root that just changed is not in the indexer yet.
pub fn after_indexer<T>(mut read: impl FnMut() -> Result<T, String>) -> Result<T, String> {
    let deadline = Instant::now().checked_add(INDEXER_WAIT).ok_or("the clock overflows")?;

    loop {
        match read() {
            Err(error) if lags(&error) && Instant::now() < deadline => std::thread::sleep(Duration::from_secs(1)),
            done => return done,
        }
    }
}

fn lags(error: &str) -> bool {
    ["Stale Root", "catches up", "holds no proof"].iter().any(|text| error.contains(text))
}

impl Withdrawal {
    /// Adds the withdrawal to `transaction`, and returns the accounts that it passes to the pool.
    pub fn add_to(
        &self,
        transaction: &mut ConfidentialTransaction,
    ) -> Result<TransactInterfaceTransferAccounts, String> {
        transaction.withdraw_to(self.mint, self.amount, self.recipient, Some(self.token_program)).map_err(text)
    }
}

impl Deposit {
    /// Adds the deposit to `transaction`, and returns the accounts that it passes to the pool.
    pub fn add_to(
        &self,
        transaction: &mut ConfidentialTransaction,
    ) -> Result<TransactInterfaceTransferAccounts, String> {
        let token_account =
            pda::associated_token_address_with_program(&self.authority, &self.mint, &self.token_program);
        transaction.deposit(Mint::new(self.mint, self.asset_id), self.amount, token_account).map_err(text)?;

        Ok(TransactInterfaceTransferAccounts::SplDeposit(TransactSplDepositAccounts {
            mint: self.mint,
            spl_interface: pda::spl_interface(&self.mint),
            token_authority: self.authority,
            user_token_account: token_account,
            token_program: self.token_program,
        }))
    }
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
