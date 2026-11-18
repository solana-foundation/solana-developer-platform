//! A vote on a stored transaction: an approval or an execution. A vault transaction's vote outputs
//! the transaction as an intent output: the SHA-256 of its instructions in message form, which the
//! registry checks the witness against. A config transaction's vote outputs the change in words.
//! A stored transaction that loads keys from lookup tables takes a `MoreAccounts` round for them.

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, Meta};

use crate::config::{string_output, ConfigTransaction};
use crate::message::StoredMessage;
use crate::refusal::{finish, Refusal, Stop};
use crate::squads::{
    Multisig, Proposal, VaultTransaction, ACTIVE, APPROVED, CONFIG_TRANSACTION_EXECUTE, EXECUTE, PROPOSAL_APPROVE,
    SQUADS, VAULT_TRANSACTION_EXECUTE, VOTE,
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
                let Some(message) = loaded(build, StoredMessage::read(stored.message)?)? else { return Ok(()) };
                build.output(&message.instructions_hash()?);

                self.emit(build, accounts, &message.execute_metas())
            }
            Self::ApproveConfig | Self::ExecuteConfig => {
                let stored = ConfigTransaction::read(&data.transaction)?;
                require_ours(ours(stored.multisig) && stored.index == transaction_index)?;
                build.output(&string_output(&stored.change)?);

                self.emit(build, accounts, &[])
            }
        }
    }

    /// The vote's Squads instruction. A vault transaction's execution names the stored message's
    /// keys, and a config transaction's execution funds a larger multisig from the rent payer.
    fn emit(self, build: &mut Build<'_>, accounts: &BuildVoteV1, keys: &[Meta]) -> core::result::Result<(), Stop> {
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

                (fixed.into_iter().chain(keys.iter().copied()).collect(), &VAULT_TRANSACTION_EXECUTE)
            }
            Self::ExecuteConfig => (
                alloc::vec![
                    Meta::writable(multisig),
                    Meta::signer(member),
                    Meta::writable(proposal),
                    Meta::readonly(transaction),
                    Meta::rent_payer(),
                    Meta::readonly(&SYSTEM),
                ],
                &CONFIG_TRANSACTION_EXECUTE,
            ),
        };

        build.instruction(&SQUADS, &metas, data).map_err(|error| Stop::Failed(error.into()))
    }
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
