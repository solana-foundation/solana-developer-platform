use std::sync::Arc;

use solana_address::Address;
use spr_client::user_registry::resolve_registered_address;
use spr_client::{
    compile_message, sign_transaction, ComputeBudgetConfig, ProverClient, Rpc as _, SignedPrivateTransaction,
    Submission, UnsignedMessage,
};

use spr_interface::pda;
use spr_program::instruction::{
    AssetDeposit, Deposit, DepositAsset, DepositSplAccounts, TransactInterfaceTransferAccounts,
    TransactSolTransferAccounts, TransactSplDepositAccounts,
};

use spr_transaction::instructions::transact::ConfidentialTransaction;
use spr_transaction::{select_spend, SOL_MINT};

use crate::statement::totals;
use crate::{error::error, Amount, Leg, NoteOut, PreparedSpend, Shielded, ShieldedError, ShieldedWallet, Statement};
impl Shielded {
    /// Moves `lamports` of the wallet's public SOL into a note of its own, and sends it.
    pub fn shield_sol(&self, wallet: &ShieldedWallet, lamports: u64) -> Result<(), ShieldedError> {
        let value = Amount { asset: SOL_MINT, amount: lamports };
        let statement = Statement {
            notes: vec![NoteOut { owner: wallet.address(), value }],
            deposits: vec![Leg { account: wallet.address(), value }],
            withdrawals: Vec::new(),
        };

        let prepared = self.prepare_deposit(wallet, wallet.address(), &statement)?;
        let transaction = sign_transaction(prepared.message.message, &[&wallet.funding])
            .map_err(|cause| error("sign the deposit")(&cause))?;

        self.client.rpc().process_transaction(transaction).map_err(|cause| error("send the deposit")(&cause))?;

        Ok(())
    }

    /// Builds `statement` for the wallet's Solana key to sign, and proves it through `prover` when it
    /// spends notes. A statement whose deposits fund exactly its notes uses the pool's `deposit`,
    /// which has no proof. Every other statement is one `transact`.
    pub fn prepare(
        &self,
        wallet: &ShieldedWallet,
        fee_payer: Address,
        statement: &Statement,
        prover: &str,
    ) -> Result<PreparedSpend, ShieldedError> {
        let deposited = totals(&statement.deposits.iter().map(|leg| leg.value).collect::<Vec<_>>())?;
        let noted = totals(&statement.notes.iter().map(|note| note.value).collect::<Vec<_>>())?;

        // The pool's `deposit` names each note's owner in the clear, so it shields only to the
        // depositor. A note for anyone else goes through `transact`, which hides its owner.
        let to_depositor = statement.notes.iter().all(|note| note.owner == wallet.address());

        match !statement.deposits.is_empty() && statement.withdrawals.is_empty() && deposited == noted && to_depositor {
            true => self.prepare_deposit(wallet, fee_payer, statement),
            false => self.prepare_transact(wallet, fee_payer, statement, prover),
        }
    }

    /// A deposit spends no note, so it needs no proof, and it is public. The wallet deposits from its
    /// own accounts only.
    fn prepare_deposit(
        &self,
        wallet: &ShieldedWallet,
        fee_payer: Address,
        statement: &Statement,
    ) -> Result<PreparedSpend, ShieldedError> {
        if statement.deposits.iter().any(|leg| leg.account != wallet.address()) {
            return Err(ShieldedError("a deposit comes from the spender's own accounts".to_owned()));
        }

        let deposits = statement
            .notes
            .iter()
            .map(|note| self.deposit_entry(note, wallet.address()))
            .collect::<Result<Vec<_>, _>>()?;

        let deposit = Deposit { tree: self.tree, depositor: wallet.address(), deposits }
            .instruction()
            .map_err(|cause| error("deposit instruction")(&cause))?;

        let (blockhash, last_valid_block_height) =
            self.client.rpc().get_latest_blockhash().map_err(|cause| error("read a blockhash")(&cause))?;
        let message = compile_message(&fee_payer, &[deposit], blockhash, ComputeBudgetConfig::for_instruction_count(1))
            .map_err(|cause| error("deposit message")(&cause))?;

        Ok(PreparedSpend { message: UnsignedMessage { message, last_valid_block_height }, nullifiers: Vec::new() })
    }

    fn deposit_entry(&self, note: &NoteOut, depositor: Address) -> Result<AssetDeposit, ShieldedError> {
        let recipient = resolve_registered_address(self.client.rpc(), note.owner)
            .map_err(|cause| error("resolve the owner's record")(&cause))?;

        let owner = recipient.address.owner_hash().map_err(|cause| error("owner hash")(&cause))?;
        let asset = match note.value.asset == SOL_MINT {
            true => DepositAsset::Sol,
            false => {
                let mint = note.value.asset;
                let token_program = self.token_program(mint)?;
                let user_token = pda::associated_token_address_with_program(&depositor, &mint, &token_program);

                DepositAsset::Spl(DepositSplAccounts { mint, user_token, token_program })
            }
        };

        Ok(AssetDeposit {
            asset,
            view_tag: recipient.address.viewing_pubkey.u(),
            owner,
            amount: note.value.amount,
            memo: None,
        })
    }

    /// One `transact`: the wallet's notes that cover the statement go in, then its deposits, its
    /// notes, its withdrawals, and the change. The settlement accounts follow the order of the
    /// deposits and withdrawals. The SDK verifies the proof against the pool's verifying key, and
    /// checks the SHA-256 of the key that the prover used.
    fn prepare_transact(
        &self,
        wallet: &ShieldedWallet,
        fee_payer: Address,
        statement: &Statement,
        prover: &str,
    ) -> Result<PreparedSpend, ShieldedError> {
        let consumed = statement.consumed()?;
        let spendable = self.spendable(wallet, &consumed.keys().copied().collect::<Vec<_>>())?;
        let inputs = consumed
            .into_iter()
            .map(|(asset, amount)| select_spend(spendable.utxos(), asset, amount))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|cause| error("select notes")(&cause))?
            .concat();
        let nullifiers = inputs.iter().map(|input| input.nullifier).collect();
        let mut transaction =
            ConfidentialTransaction::new(inputs, fee_payer).map_err(|cause| error("transaction")(&cause))?;

        let deposits = statement
            .deposits
            .iter()
            .map(|leg| self.add_deposit(&mut transaction, leg))
            .collect::<Result<Vec<_>, _>>()?;

        for note in &statement.notes {
            let recipient = resolve_registered_address(self.client.rpc(), note.owner)
                .map_err(|cause| error("resolve the owner's record")(&cause))?;
            transaction
                .transfer_with_ring(&recipient.address, self.mint(note.value.asset)?, note.value.amount, None)
                .map_err(|cause| error("note")(&cause))?;
        }

        let withdrawals = statement
            .withdrawals
            .iter()
            .map(|leg| {
                let token_program =
                    (leg.value.asset != SOL_MINT).then(|| self.token_program(leg.value.asset)).transpose()?;

                transaction
                    .withdraw_to(leg.value.asset, leg.value.amount, leg.account, token_program)
                    .map_err(|cause| error("withdrawal")(&cause))
            })
            .collect::<Result<Vec<_>, _>>()?;

        let signed = SignedPrivateTransaction {
            transaction: transaction.encrypt(&wallet.keypair).map_err(|cause| error("encrypt")(&cause))?,
            settlement_transfers: deposits.into_iter().chain(withdrawals).collect(),
        };

        let message = Submission::new(&signed, fee_payer, &wallet.keypair)
            .with_prover(Arc::new(ProverClient::new(prover.to_owned())))
            .finish_unsigned_sync(&self.client)
            .map_err(|cause| error("prove")(&cause))?;

        Ok(PreparedSpend { message, nullifiers })
    }

    /// A public amount into the spend from the spender's own account, and its settlement accounts.
    fn add_deposit(
        &self,
        transaction: &mut ConfidentialTransaction,
        leg: &Leg,
    ) -> Result<TransactInterfaceTransferAccounts, ShieldedError> {
        let deposit = |cause: &dyn core::fmt::Display| error("deposit")(cause);

        if leg.value.asset == SOL_MINT {
            transaction.deposit_sol(leg.value.amount, leg.account).map_err(|cause| deposit(&cause))?;

            return Ok(TransactInterfaceTransferAccounts::Sol(TransactSolTransferAccounts { recipient: leg.account }));
        }

        let mint = leg.value.asset;
        let token_program = self.token_program(mint)?;
        let user_token_account = pda::associated_token_address_with_program(&leg.account, &mint, &token_program);
        transaction.deposit(self.mint(mint)?, leg.value.amount, user_token_account).map_err(|cause| deposit(&cause))?;

        Ok(TransactInterfaceTransferAccounts::SplDeposit(TransactSplDepositAccounts {
            mint,
            spl_interface: pda::spl_interface(&mint),
            token_authority: leg.account,
            user_token_account,
            token_program,
        }))
    }
}
