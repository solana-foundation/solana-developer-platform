//! Shielded spends of the wallet's keys, through Solana Privacy Rings. The intents service asks the
//! wallet to build a spend's statement, because only the key holder can, and the wallet records each
//! spend that it builds, so that it signs only those (`send.rs`).

use sdp_intents_client::message::solana_address;
use serde_json::{json, Value};

use sdp_intents_client::json::instruction as instruction_json;
use sdp_intents_client::message::WireMessage;
use sdp_intents_planner::{AccountMeta, Instruction, ShieldedLeg, ShieldedSpend, ASSOCIATED_TOKEN_PROGRAM};
use sdp_intents_privacy_rings::{
    nullifier_accounts, proving_key_set, Amount, Leg, NoteOut, PreparedSpend, Shielded, Statement, TokenAccount,
};

use sdp_intents_spec::{AccountRole, Address};

use crate::error::WalletError;
use crate::Wallet;

/// How long a build waits for the indexer to show enough private funds.
const BALANCE_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// The associated token program's `CreateIdempotent`.
const CREATE_IDEMPOTENT: u8 = 1;

impl Wallet {
    /// The `spend` of a `build`, and `prover`: `wallet` or `service`. Builds and proves the
    /// statement with the spender's keys, records it, and answers its pool instructions and its
    /// nullifier accounts.
    pub fn build(&self, body: &Value) -> Result<Value, WalletError> {
        self.build_request(crate::requests::parse(body)?)
    }

    pub(crate) fn build_request(&self, request: crate::requests::BuildRequest) -> Result<Value, WalletError> {
        let crate::requests::build::BuildInputs { spend, fee_payer, rent_payer, prover } = request.inputs()?;

        if spend.circuit.proving_keys != proving_key_set() {
            return Err(WalletError::refused(
                "unknownCircuit",
                "the spend pins a proving key set that this wallet does not hold",
            ));
        }

        let statement = statement(&spend)?;
        let wallet = self.shielded_wallet(&spend.spender)?;
        let ring = Shielded::connect(&self.endpoints()?);

        // A deposit that just landed reaches the indexer a moment later.
        statement
            .consumed()?
            .into_iter()
            .try_for_each(|(asset, amount)| ring.await_balance(&wallet, Amount { asset, amount }, BALANCE_WAIT))?;

        let prover = match prover {
            crate::requests::build::Prover::Wallet => self.endpoints()?.prover,
            crate::requests::build::Prover::Service => self.service_prover.clone(),
        };

        let creates: Vec<Instruction> = ring
            .missing_token_accounts(&statement)?
            .into_iter()
            .map(|account| create_token_account(&account, rent_payer))
            .collect();
        let prepared = ring.prepare(&wallet, solana_address(fee_payer), &statement, &prover)?;

        self.answer(&prepared, spend, creates)
    }

    /// The pool instruction, after `creates`: the recipient token accounts that the pool pays into.
    fn answer(
        &self,
        prepared: &PreparedSpend,
        spend: ShieldedSpend,
        creates: Vec<Instruction>,
    ) -> Result<Value, WalletError> {
        let message = WireMessage::parse(&prepared.message_bytes())?;
        let pool: Vec<Instruction> =
            self.client.decode(&message)?.instructions.into_iter().filter(|built| !built.is_budget()).collect();
        let accounts: Vec<String> = nullifier_accounts(prepared).iter().map(|account| account.to_string()).collect();

        let mut built =
            self.built.lock().map_err(|_| WalletError::failed("wallet", "the record of spends is poisoned"))?;
        pool.iter().for_each(|instruction| {
            built.insert(crate::fingerprint(instruction), spend.clone());
        });

        Ok(json!({
            "kind": "instructions",
            "instructions": creates.iter().chain(&pool).map(instruction_json).collect::<Vec<_>>(),
            "outputs": {},
            "nullifierAccounts": accounts,
        }))
    }
}
/// The statement in the protocol's own types. A note here carries no data yet.
fn statement(spend: &ShieldedSpend) -> Result<Statement, WalletError> {
    let value = |asset: Address, amount: u64| Amount { asset: solana_address(asset), amount };
    let leg = |leg: &ShieldedLeg| Leg { account: solana_address(leg.account), value: value(leg.asset, leg.amount) };

    if spend.notes.iter().any(|note| !note.data.is_empty()) {
        return Err(WalletError::refused("shielded", "a Privacy Rings note here carries no data"));
    }

    Ok(Statement {
        notes: spend
            .notes
            .iter()
            .map(|note| NoteOut { owner: solana_address(note.owner), value: value(note.asset, note.amount) })
            .collect(),
        deposits: spend.deposits.iter().map(leg).collect(),
        withdrawals: spend.withdrawals.iter().map(leg).collect(),
    })
}

/// `CreateIdempotent` of `account`, funded by the rent payer.
fn create_token_account(account: &TokenAccount, rent_payer: Address) -> Instruction {
    let meta = |address: solana_address::Address, role| AccountMeta { address: Address(address.to_bytes()), role };

    Instruction {
        program: ASSOCIATED_TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta { address: rent_payer, role: AccountRole::WritableSigner },
            meta(account.address, AccountRole::Writable),
            meta(account.owner, AccountRole::Readonly),
            meta(account.mint, AccountRole::Readonly),
            AccountMeta { address: Address::default(), role: AccountRole::Readonly },
            meta(account.token_program, AccountRole::Readonly),
        ],
        data: vec![CREATE_IDEMPOTENT],
    }
}
