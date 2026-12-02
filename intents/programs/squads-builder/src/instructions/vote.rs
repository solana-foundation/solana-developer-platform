//! A vote on a stored transaction: an approval or an execution. A vault transaction's vote outputs
//! the transaction as an intent output: the SHA-256 of its instructions in message form, which the
//! registry checks the witness against, and what checks it when it runs. A transaction with stored
//! checks hashes only its segments' instructions, because the checks change nothing. A config
//! transaction's vote outputs the change in words.
//! A stored transaction that loads keys from lookup tables takes a `MoreAccounts` round for them.

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_builder::payer::{payer_for, SquadsV4};
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, Meta};
use sdp_intents_engine::{ExpandedCheck, NO_EXPIRY};
use sdp_intents_spec::Address as SpecAddress;

use crate::checks_output;
use crate::config::{ConfigTransaction, MembersChange};
use crate::message::{LoadedInstruction, LoadedMessage, StoredMessage};
use crate::refusal::{finish, Refusal, Stop};
use crate::segments::{coverage, Coverage, Segment};
use crate::squads::{
    multisig_len, Multisig, Proposal, VaultTransaction, ACTIVE, APPROVED, CONFIG_TRANSACTION_EXECUTE, EXECUTE,
    PROPOSAL_APPROVE, SQUADS, VAULT_TRANSACTION_EXECUTE, VOTE,
};

/// The accounts of an approval and an execution.
#[derive(Accounts)]
pub struct BuildVoteV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildVoteV1Args<'a> {
    pub transaction_index: u64,
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildVoteV1>, vote: Vote, args: BuildVoteV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildVoteV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;

    finish(vote.build(&mut build, &ctx.accounts, args.transaction_index), build)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Vote {
    ApproveTransaction,
    ExecuteTransaction,
    ApproveConfig,
    ExecuteConfig,
}

impl Vote {
    fn build(
        self,
        build: &mut Build<'_>,
        accounts: &BuildVoteV1,
        transaction_index: u64,
    ) -> core::result::Result<(), Stop> {
        let data = SquadsData::borrow(accounts)?;
        let settings = Multisig::read(&data.multisig, accounts.member.address())?;
        let proposal = Proposal::read(&data.proposal)?;
        let ours = |key: &[u8; 32]| key == accounts.multisig.address().as_array();
        require_ours(ours(proposal.multisig) && proposal.transaction_index == transaction_index)?;

        match self {
            Self::ApproveTransaction | Self::ApproveConfig => approvable(&settings, &proposal, transaction_index)?,
            Self::ExecuteTransaction => executable(&settings, &proposal)?,
            Self::ExecuteConfig => {
                executable(&settings, &proposal)?;

                if transaction_index <= settings.stale_transaction_index {
                    return Err(Refusal::Stale.into());
                }
            }
        }

        match self {
            Self::ApproveTransaction | Self::ExecuteTransaction => {
                let stored = VaultTransaction::read(&data.transaction)?;
                require_ours(ours(stored.multisig) && stored.index == transaction_index)?;
                let transaction = SpecAddress(accounts.transaction.address().to_bytes());
                let binding = stored.binding_signer(&transaction).ok();
                let Some(message) = loaded(build, StoredMessage::read(stored.message)?)? else { return Ok(()) };
                let instructions = message.instructions()?;

                match coverage(&instructions, binding.as_ref())? {
                    Coverage::Bare => {
                        build.output(&message.instructions_hash(0..instructions.len())?);
                        build.output_bytes(checks_output::not_checked().as_bytes())?;
                    }
                    Coverage::Checked(segments) => {
                        let expires_at = unexpired(&instructions, &segments)?;
                        let spans = segments.into_iter().flat_map(|segment| segment.span);
                        build.output(&message.instructions_hash(spans)?);
                        build.output_bytes(checks_output::checked(expires_at).as_bytes())?;
                    }
                }

                self.emit(build, accounts, &message.execute_metas())
            }
            Self::ApproveConfig | Self::ExecuteConfig => {
                let stored = ConfigTransaction::read(&data.transaction)?;
                require_ours(ours(stored.multisig) && stored.index == transaction_index)?;
                build.output_bytes(stored.change.as_bytes())?;

                let funding = match self {
                    Self::ExecuteConfig => {
                        config_funding(&settings, data.multisig.len(), stored.members_change, accounts.member.address())
                    }
                    Self::ApproveTransaction | Self::ExecuteTransaction | Self::ApproveConfig => None,
                };

                self.emit(build, accounts, funding.as_ref().map_or(&[], |funding| funding.as_slice()))
            }
        }
    }

    /// The vote's Squads instruction, with `optional` after its fixed accounts. A vault transaction's
    /// execution names the stored message's keys, and a config transaction's execution its funding.
    fn emit(self, build: &mut Build<'_>, accounts: &BuildVoteV1, optional: &[Meta]) -> core::result::Result<(), Stop> {
        let multisig = accounts.multisig.address();
        let member = accounts.member.address();
        let proposal = accounts.proposal.address();
        let transaction = accounts.transaction.address();
        let (metas, data): (alloc::vec::Vec<Meta>, &[u8]) = match self {
            Self::ApproveTransaction | Self::ApproveConfig => (
                alloc::vec![Meta::readonly(multisig), Meta::writable_signer(member), Meta::writable(proposal)],
                &PROPOSAL_APPROVE,
            ),
            Self::ExecuteTransaction => {
                let fixed = [
                    Meta::readonly(multisig),
                    Meta::writable(proposal),
                    Meta::readonly(transaction),
                    Meta::signer(member),
                ];

                (fixed.into_iter().chain(optional.iter().copied()).collect(), &VAULT_TRANSACTION_EXECUTE)
            }
            Self::ExecuteConfig => {
                let fixed = [
                    Meta::writable(multisig),
                    Meta::signer(member),
                    Meta::writable(proposal),
                    Meta::readonly(transaction),
                ];

                (fixed.into_iter().chain(optional.iter().copied()).collect(), &CONFIG_TRANSACTION_EXECUTE)
            }
        };

        Ok(build.instruction(&SQUADS, &metas, data)?)
    }
}

/// The optional payer and System program of `config_transaction_execute`. Squads takes them only
/// for actions that add a member, and grows the multisig from the payer only when the members do not
/// fit. The rent payer funds that growth, and the member stands as the payer when nothing grows,
/// because the planner refuses a rent payer that funds no account.
fn config_funding(
    settings: &Multisig,
    multisig_data_len: usize,
    change: MembersChange,
    member: &Address,
) -> Option<[Meta; 2]> {
    if change.added == 0 {
        return None;
    }

    let payer = match multisig_len(change.members_after(settings.members)) > multisig_data_len {
        true => Meta::writable_signer(&payer_for::<SquadsV4>()),
        false => Meta::writable_signer(member),
    };

    Some([payer, Meta::readonly(&SYSTEM)])
}

fn require_ours(ours: bool) -> core::result::Result<(), Stop> {
    match ours {
        true => Ok(()),
        false => Err(Refusal::WrongTransaction.into()),
    }
}

/// The member votes, the proposal takes votes, and no later change of the multisig made it stale.
fn approvable(settings: &Multisig, proposal: &Proposal<'_>, transaction_index: u64) -> core::result::Result<(), Stop> {
    if settings.member_permissions & VOTE == 0 {
        return Err(Refusal::NotAVoter.into());
    }

    if proposal.status != ACTIVE {
        return Err(Refusal::NotActive.into());
    }

    if transaction_index <= settings.stale_transaction_index {
        return Err(Refusal::Stale.into());
    }

    Ok(())
}

/// The member executes, the proposal is approved, and the time lock has passed since the approval.
/// Squads executes a vault transaction even once its proposal is stale.
fn executable(settings: &Multisig, proposal: &Proposal<'_>) -> core::result::Result<(), Stop> {
    if settings.member_permissions & EXECUTE == 0 {
        return Err(Refusal::NotAnExecutor.into());
    }

    let approved_at = match (proposal.status, proposal.status_since) {
        (APPROVED, Some(approved_at)) => approved_at,
        _ => return Err(Refusal::NotApproved.into()),
    };

    if Clock::get()?.unix_timestamp.saturating_sub(approved_at) < i64::from(settings.time_lock) {
        return Err(Refusal::TimeLocked.into());
    }

    Ok(())
}

/// The earliest expiry of the stored checks, which must be in the future. The registry refuses a
/// segment after its check's expiry, so the transaction cannot run after the earliest one.
fn unexpired(instructions: &[LoadedInstruction<'_>], segments: &[Segment]) -> core::result::Result<u64, Stop> {
    let expiry = |segment: &Segment| {
        let check = instructions.get(segment.check).ok_or(Refusal::BadCheck)?;
        let accounts: alloc::vec::Vec<SpecAddress> = check.accounts.iter().map(|key| key.address).collect();
        let expanded = ExpandedCheck::read(check.data, &accounts).map_err(|_| Refusal::BadCheck)?;

        Ok::<u64, Refusal>(expanded.check().map_err(|_| Refusal::BadCheck)?.expires_at)
    };
    let earliest = segments.iter().map(expiry).collect::<core::result::Result<alloc::vec::Vec<u64>, Refusal>>()?;
    let earliest = earliest.into_iter().min().unwrap_or(NO_EXPIRY);
    let now = u64::try_from(Clock::get()?.unix_timestamp).map_err(|_| Refusal::Expired)?;

    match earliest > now {
        true => Ok(earliest),
        false => Err(Refusal::Expired.into()),
    }
}

/// The stored message with the keys that its tables load, or `None` once the build asked for the
/// tables.
fn loaded<'d>(
    build: &mut Build<'_>,
    message: StoredMessage<'d>,
) -> core::result::Result<Option<LoadedMessage<'d>>, Stop> {
    let tables = message.lookup_tables();

    if tables.is_empty() {
        return Ok(Some(message.load(&[])?));
    }

    match build.require_accounts(&tables)? {
        Some(views) => Ok(Some(message.load(views)?)),
        None => Ok(None),
    }
}

/// The data of the multisig, the proposal, and the stored transaction, borrowed for one build.
struct SquadsData<'a> {
    multisig: Ref<'a, [u8]>,
    proposal: Ref<'a, [u8]>,
    transaction: Ref<'a, [u8]>,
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
}
