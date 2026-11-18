//! The builder of `solana.org/squads-v4-propose`, `solana.org/squads-v4-approve`, and
//! `solana.org/squads-v4-execute`. Each returns the Squads v4 instructions of one action of
//! `member`, and its one output is the vault transaction that the action proposes, approves, or
//! runs, as an intent output: the SHA-256 of its instructions in message form. The registry checks
//! the intent that the signer reads against it (`DESIGN.md`, 4.7).
//!
//! The implementation derives the transaction and the proposal from the multisig and the index, so
//! the builder only reads them. It refuses a vote or an execution that Squads would refuse. A stored
//! transaction that loads keys from lookup tables takes a `MoreAccounts` round for the tables.

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_builder::{Build, Meta};

extern crate alloc;

mod message;
mod propose;
mod refusal;
mod squads;
mod stated_build;

pub use refusal::Refusal;
pub use squads::SQUADS;

use crate::message::StoredMessage;
use crate::refusal::Stop;
use crate::squads::{Multisig, Proposal, VaultTransaction, ACTIVE, APPROVED, EXECUTE, INITIATE, VOTE};

declare_id!("Fyd2Z6C4cPo2MehvavrEVwfn5tAEmRHrbvv7mc8LmoWC");

/// `proposal_approve` with no memo.
const PROPOSAL_APPROVE: [u8; 9] = [0x90, 0x25, 0xa4, 0x88, 0xbc, 0xd8, 0x2a, 0xf8, 0];
const VAULT_TRANSACTION_EXECUTE: [u8; 8] = [0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab];
const VAULT_TRANSACTION_CREATE: [u8; 8] = [0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3];
const PROPOSAL_CREATE: [u8; 8] = [0xdc, 0x3c, 0x49, 0xe0, 0x1e, 0x6c, 0x4f, 0x9f];
const SYSTEM_PROGRAM: Address = Address::new_from_array([0; 32]);

#[program]
pub mod squads_builder {
    use super::*;

    /// `intent` is the stated intent's document, which names the interface and the implementation
    /// in the version accounts. `stated_build` is the planner's build of a program recipe.
    pub fn build_propose_v1(
        ctx: &mut Context<BuildProposeV1>,
        transaction_index: u64,
        intent: &[u8],
        stated_build: &[u8],
        bumps: &[u8],
    ) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildProposeV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;
        let proposal =
            Proposed { accounts: &ctx.accounts, remaining: &remaining, transaction_index, intent, stated_build };

        finish(proposal.build(&mut build), build)
    }

    pub fn build_approve_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildVoteV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        finish(build_approve(&mut build, &ctx.accounts, transaction_index), build)
    }

    pub fn build_execute_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildVoteV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        finish(build_execute(&mut build, &ctx.accounts, transaction_index), build)
    }
}

/// The accounts of a proposal, an approval, and an execution.
#[derive(Accounts)]
pub struct BuildVoteV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
}

fn finish(built: core::result::Result<(), Stop>, build: Build<'_>) -> Result<()> {
    match built {
        Ok(()) => Ok(build.finish()?),
        Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
        Err(Stop::Failed(error)) => Err(error),
    }
}

/// The accounts of a proposal: the vote's, then the stated intent's interface and implementation
/// in the registry's version accounts. The intent's own accounts come in `MoreAccounts` rounds.
#[derive(Accounts)]
pub struct BuildProposeV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
    pub interface: UncheckedAccount,
    pub implementation: UncheckedAccount,
}

/// A proposal at the multisig's next index. The rent payer funds the transaction and the proposal.
struct Proposed<'p> {
    accounts: &'p BuildProposeV1,
    remaining: &'p [AccountView],
    transaction_index: u64,
    intent: &'p [u8],
    stated_build: &'p [u8],
}

impl Proposed<'_> {
    fn build(&self, build: &mut Build<'_>) -> core::result::Result<(), Stop> {
        let accounts = self.accounts;
        let multisig = accounts.multisig.account();

        if !multisig.owned_by(&SQUADS) {
            return Err(Refusal::NotSquads.into());
        }

        let settings = Multisig::read(&multisig.try_borrow()?, accounts.member.address())?;

        if settings.member_permissions & INITIATE == 0 {
            return Err(Refusal::NotAnInitiator.into());
        }

        if settings.transaction_index.checked_add(1) != Some(self.transaction_index) {
            return Err(Refusal::NotNextIndex.into());
        }

        let vault_seeds: [&[u8]; 4] = [b"multisig", multisig.address().as_ref(), b"vault", &[0]];
        let vault = build.program_address(&vault_seeds, &SQUADS).map_err(|error| Stop::Failed(error.into()))?;
        let vault = sdp_intents_spec::Address(vault.to_bytes());

        let Some(instructions) = self.stated_instructions(build, &vault)? else { return Ok(()) };
        let message = propose::compile(&instructions, &vault)?;
        self.emit(build, &message)
    }

    /// The stated intent's instructions, or `None` once the build asked for the accounts of another
    /// round. The accounts of earlier rounds precede the last account, which is scratch or the rent
    /// payer.
    fn stated_instructions(
        &self,
        build: &mut Build<'_>,
        vault: &sdp_intents_spec::Address,
    ) -> core::result::Result<Option<alloc::vec::Vec<propose::BuiltInstruction>>, Stop> {
        let accounts = self.accounts;
        let earlier = self.remaining.split_last().map_or(&[][..], |(_, earlier)| earlier);
        let earlier_addresses: alloc::vec::Vec<Address> = earlier.iter().map(|view| *view.address()).collect();
        build.require_accounts(&earlier_addresses).map_err(|error| Stop::Failed(error.into()))?;

        let named = [
            &accounts.multisig,
            &accounts.member,
            &accounts.transaction,
            &accounts.proposal,
            &accounts.interface,
            &accounts.implementation,
        ];
        let views: alloc::vec::Vec<AccountView> =
            named.iter().map(|account| *account.account()).chain(earlier.iter().copied()).collect();
        let chain = propose::ViewChain::borrow(&views)?;
        let documents =
            [chain.version(accounts.interface.address())?, chain.version(accounts.implementation.address())?];

        match propose::build_stated(&chain, documents, self.intent, vault, self.stated_build)? {
            propose::Resolved::Built(instructions) => Ok(Some(instructions)),
            propose::Resolved::MoreAccounts(addresses) => {
                let addresses: alloc::vec::Vec<Address> =
                    addresses.iter().map(|address| Address::new_from_array(address.0)).collect();
                build.require_accounts(&addresses).map_err(|error| Stop::Failed(error.into()))?;

                Ok(None)
            }
        }
    }

    fn emit(&self, build: &mut Build<'_>, message: &[u8]) -> core::result::Result<(), Stop> {
        let accounts = self.accounts;
        let message_len = u32::try_from(message.len()).map_err(|_| Refusal::TooLarge)?;
        let create_data = [&VAULT_TRANSACTION_CREATE[..], &[0, 0], &message_len.to_le_bytes(), message, &[0]].concat();
        let proposal_data = [&PROPOSAL_CREATE[..], &self.transaction_index.to_le_bytes(), &[0]].concat();
        let create = [
            Meta::writable(accounts.multisig.address()),
            Meta::writable(accounts.transaction.address()),
            Meta::signer(accounts.member.address()),
            Meta::rent_payer(),
            Meta::readonly(&SYSTEM_PROGRAM),
        ];
        let proposal = [
            Meta::readonly(accounts.multisig.address()),
            Meta::writable(accounts.proposal.address()),
            Meta::signer(accounts.member.address()),
            Meta::rent_payer(),
            Meta::readonly(&SYSTEM_PROGRAM),
        ];

        build.instruction(&SQUADS, &create, &create_data).map_err(|error| Stop::Failed(error.into()))?;
        build.instruction(&SQUADS, &proposal, &proposal_data).map_err(|error| Stop::Failed(error.into()))
    }
}

fn build_approve(
    build: &mut Build<'_>,
    accounts: &BuildVoteV1,
    transaction_index: u64,
) -> core::result::Result<(), Stop> {
    let data = SquadsData::borrow(accounts)?;
    let read = data.read(accounts, transaction_index)?;

    if read.settings.member_permissions & VOTE == 0 {
        return Err(Refusal::NotAVoter.into());
    }

    if read.proposal.status != ACTIVE {
        return Err(Refusal::NotActive.into());
    }

    if transaction_index <= read.settings.stale_transaction_index {
        return Err(Refusal::Stale.into());
    }

    let Some(message) = loaded(build, read.message)? else { return Ok(()) };
    build.output(&message.instructions_hash()?);

    let metas = [
        Meta::readonly(accounts.multisig.address()),
        Meta::writable_signer(accounts.member.address()),
        Meta::writable(accounts.proposal.address()),
    ];
    build.instruction(&SQUADS, &metas, &PROPOSAL_APPROVE).map_err(|error| Stop::Failed(error.into()))
}

/// The time lock runs from the approval. Squads executes an approved proposal even once it is stale.
fn build_execute(
    build: &mut Build<'_>,
    accounts: &BuildVoteV1,
    transaction_index: u64,
) -> core::result::Result<(), Stop> {
    let data = SquadsData::borrow(accounts)?;
    let read = data.read(accounts, transaction_index)?;

    if read.settings.member_permissions & EXECUTE == 0 {
        return Err(Refusal::NotAnExecutor.into());
    }

    let approved_at = match (read.proposal.status, read.proposal.status_since) {
        (APPROVED, Some(approved_at)) => approved_at,
        _ => return Err(Refusal::NotApproved.into()),
    };

    if Clock::get()?.unix_timestamp.saturating_sub(approved_at) < i64::from(read.settings.time_lock) {
        return Err(Refusal::TimeLocked.into());
    }

    let Some(message) = loaded(build, read.message)? else { return Ok(()) };
    build.output(&message.instructions_hash()?);

    let fixed = [
        Meta::readonly(accounts.multisig.address()),
        Meta::writable(accounts.proposal.address()),
        Meta::readonly(accounts.transaction.address()),
        Meta::signer(accounts.member.address()),
    ];
    let metas: alloc::vec::Vec<Meta> = fixed.into_iter().chain(message.execute_metas()).collect();
    build.instruction(&SQUADS, &metas, &VAULT_TRANSACTION_EXECUTE).map_err(|error| Stop::Failed(error.into()))
}

/// The stored message with the keys that its tables load, or `None` once the build asked for the
/// tables.
fn loaded<'d>(
    build: &mut Build<'_>,
    message: StoredMessage<'d>,
) -> core::result::Result<Option<StoredMessage<'d>>, Stop> {
    let tables = message.lookup_tables();

    if tables.is_empty() {
        return Ok(Some(message));
    }

    match build.require_accounts(&tables).map_err(|error| Stop::Failed(error.into()))? {
        Some(views) => Ok(Some(message.load(views)?)),
        None => Ok(None),
    }
}

/// The data of the multisig, the proposal, and the vault transaction, borrowed for one build.
struct SquadsData<'a> {
    multisig: Ref<'a, [u8]>,
    proposal: Ref<'a, [u8]>,
    transaction: Ref<'a, [u8]>,
}

/// What a vote reads: the multisig's settings, the proposal, and the stored message.
struct Read<'d> {
    settings: Multisig,
    proposal: Proposal<'d>,
    message: StoredMessage<'d>,
}

impl<'a> SquadsData<'a> {
    fn borrow(accounts: &'a BuildVoteV1) -> core::result::Result<Self, Stop> {
        let [multisig, transaction, proposal] =
            [&accounts.multisig, &accounts.transaction, &accounts.proposal].map(|account| account.account());

        if [multisig, transaction, proposal].iter().any(|account| !account.owned_by(&SQUADS)) {
            return Err(Refusal::NotSquads.into());
        }

        Ok(Self {
            multisig: multisig.try_borrow()?,
            proposal: proposal.try_borrow()?,
            transaction: transaction.try_borrow()?,
        })
    }

    /// The proposal and the transaction must belong to the multisig at `transaction_index`.
    fn read(&self, accounts: &BuildVoteV1, transaction_index: u64) -> core::result::Result<Read<'_>, Stop> {
        let settings = Multisig::read(&self.multisig, accounts.member.address())?;
        let proposal = Proposal::read(&self.proposal)?;
        let stored = VaultTransaction::read(&self.transaction)?;

        let ours = |key: &[u8; 32]| key == accounts.multisig.address().as_array();
        let indexed = proposal.transaction_index == transaction_index && stored.index == transaction_index;

        if !ours(proposal.multisig) || !ours(stored.multisig) || !indexed {
            return Err(Refusal::WrongTransaction.into());
        }

        Ok(Read { settings, proposal, message: StoredMessage::read(stored.message)? })
    }
}
