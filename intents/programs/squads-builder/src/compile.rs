//! Squads' compact message of a proposal's instructions (`sdp_intents_engine::squads_message`). Each
//! intent of the proposal is one segment: its `verify_intent_v1`, then its instructions
//! (`DESIGN.md`, 4.7.1).

use alloc::vec::Vec;

use sdp_intents_engine::{
    squads_message_with_tables, LookupTable, MessageInstruction, SquadsMessageError, StoredCheck,
};
use sdp_intents_spec::{AccountRole, Address, REGISTRY_PROGRAM};

use crate::refusal::Refusal;

/// One instruction that the engine built, held whole for the compile.
pub struct BuiltInstruction {
    pub(crate) program: Address,
    pub(crate) accounts: Vec<(Address, AccountRole)>,
    pub(crate) data: Vec<u8>,
}

impl MessageInstruction for BuiltInstruction {
    fn program(&self) -> Address {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        self.accounts.get(index).copied()
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}

/// One intent's instructions and what its check needs: the fields of the stored check, the
/// registry's two indexes and two versions, the chain, the guarded accounts, and a program recipe's
/// builder, which the registry calls.
pub struct CheckedSegment {
    pub(crate) intent: Vec<u8>,
    pub(crate) outputs: Vec<u8>,
    pub(crate) bumps: Vec<u8>,
    pub(crate) builder_bumps: Vec<u8>,
    pub(crate) indexes_and_versions: [Address; 4],
    pub(crate) chain: Vec<Address>,
    pub(crate) guarded: Vec<Address>,
    pub(crate) builder: Option<Address>,
    pub(crate) instructions: Vec<BuiltInstruction>,
}

/// The accounts that every stored check names: the transaction, its binding signer, and the vault.
pub struct StoredAccounts {
    pub(crate) transaction: Address,
    pub(crate) binding: Address,
    pub(crate) vault: Address,
}

/// A stated flow: its intent, which the first check holds, and its implementation's version
/// account, which each check names to derive its step.
pub struct StoredFlow<'f> {
    pub(crate) intent: &'f [u8],
    pub(crate) implementation: Address,
}

/// What every stored check of one proposal shares. `expires_at` is the proposer's expiry, or
/// `NO_EXPIRY`. The stored message loads keys from `tables`, and each check names them to read it.
pub struct StoredProposal<'p> {
    pub(crate) accounts: StoredAccounts,
    pub(crate) flow: Option<StoredFlow<'p>>,
    pub(crate) expires_at: u64,
    pub(crate) tables: &'p [LookupTable<'p>],
}

/// The compact message of the segments.
pub fn compile(segments: &[CheckedSegment], proposal: &StoredProposal<'_>) -> Result<Vec<u8>, Refusal> {
    let mut stored = Vec::new();

    for (position, segment) in segments.iter().enumerate() {
        let at = u8::try_from(stored.len()).map_err(|_| Refusal::TooLarge)?;
        stored.push(segment.check(at, proposal, position == 0)?);
        stored.extend(segment.instructions.iter().map(BuiltInstruction::clone_whole));
    }

    let accounts = &proposal.accounts;

    match squads_message_with_tables(&stored, &[accounts.vault, accounts.binding], proposal.tables) {
        Ok(message) => Ok(message.bytes),
        Err(SquadsMessageError::NotMultisigSigner) => Err(Refusal::NotVaultSigner),
        Err(SquadsMessageError::UnusedTable) => Err(Refusal::UnusedTable),
        Err(
            SquadsMessageError::TooManyAccounts
            | SquadsMessageError::TooManyInstructions
            | SquadsMessageError::DataTooLong,
        ) => Err(Refusal::TooLarge),
    }
}

impl BuiltInstruction {
    fn clone_whole(&self) -> Self {
        Self { program: self.program, accounts: self.accounts.clone(), data: self.data.clone() }
    }
}

impl CheckedSegment {
    /// The segment's `verify_intent_v1` at position `at` of the stored message.
    fn check(&self, at: u8, proposal: &StoredProposal<'_>, first: bool) -> Result<BuiltInstruction, Refusal> {
        let accounts = &proposal.accounts;
        let flow = proposal.flow.as_ref();
        let witness = match flow {
            Some(flow) if first => flow.intent,
            Some(_) | None => &[],
        };
        let roles: Vec<u8> = self.named().map(|(_, role)| u8::from(role)).collect();
        let check = StoredCheck {
            at,
            built: u8::try_from(self.instructions.len()).map_err(|_| Refusal::TooLarge)?,
            tables: u8::try_from(proposal.tables.len()).map_err(|_| Refusal::TooLarge)?,
            chain_len: u8::try_from(self.chain.len()).map_err(|_| Refusal::TooLarge)?,
            guarded: u8::try_from(self.guarded.len()).map_err(|_| Refusal::TooLarge)?,
            expires_at: proposal.expires_at,
            roles: &roles,
            intent: &self.intent,
            outputs: &self.outputs,
            bumps: &self.bumps,
            builder_bumps: &self.builder_bumps,
            witness,
        };
        let readonly = |address: &Address| (*address, AccountRole::Readonly);
        let own = [
            readonly(&accounts.transaction),
            (accounts.binding, AccountRole::ReadonlySigner),
            readonly(&REGISTRY_PROGRAM),
        ];
        let payers = [(accounts.vault, AccountRole::ReadonlySigner); 2];
        let passed: Vec<(Address, AccountRole)> = own
            .into_iter()
            .chain(proposal.tables.iter().map(|table| readonly(&table.address)))
            .chain(flow.map(|flow| readonly(&flow.implementation)))
            .chain(payers)
            .chain(self.indexes_and_versions.iter().map(readonly))
            .chain(self.chain.iter().chain(&self.guarded).map(readonly))
            .chain(self.others().iter().map(readonly))
            .collect();

        let addresses: Vec<Address> = passed.iter().map(|(address, _)| *address).collect();

        Ok(BuiltInstruction {
            program: Address(crate::ID.to_bytes()),
            data: check.write(&addresses).map_err(|_| Refusal::TooLarge)?,
            accounts: passed,
        })
    }

    /// Each account of the instructions with the builder's role, in order.
    fn named(&self) -> impl Iterator<Item = (Address, AccountRole)> + '_ {
        self.instructions.iter().flat_map(|instruction| instruction.accounts.iter().copied())
    }

    /// The accounts that the instructions name, their programs, and the builder, which neither the
    /// chain nor the guarded accounts hold. `check_intent` indexes the instructions into these.
    fn others(&self) -> Vec<Address> {
        let programs = self.instructions.iter().map(|instruction| instruction.program);
        let named = self.named().map(|(address, _)| address).chain(programs).chain(self.builder);

        named.fold(Vec::new(), |mut others, address| {
            let held = self.chain.contains(&address) || self.guarded.contains(&address) || others.contains(&address);

            if !held {
                others.push(address);
            }

            others
        })
    }
}
