//! A proposal of the intent that the signer states, at the multisig's next index.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, Meta};

use crate::compile::{compile, BuiltInstruction};
use crate::refusal::{finish, Refusal, Stop};
use crate::squads::{Multisig, INITIATE, PROPOSAL_CREATE, SQUADS, VAULT_TRANSACTION_CREATE};
use crate::stated_intent::{build_stated, Resolved};
use crate::view_chain::ViewChain;

/// The accounts of a vote, the stated intent's interface and implementation in the registry's
/// version accounts, then the vault, which pays for the stated intent. The intent's own accounts come
/// in `MoreAccounts` rounds.
#[derive(Accounts)]
pub struct BuildProposeV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
    pub interface: UncheckedAccount,
    pub implementation: UncheckedAccount,
    pub vault: UncheckedAccount,
}

/// `intent` is the stated intent's document, which names the interface and the implementation in
/// the version accounts. `stated_build` is the planner's build of a program recipe.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildProposeV1Args<'a> {
    pub transaction_index: u64,
    pub intent: &'a [u8],
    pub stated_build: &'a [u8],
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildProposeV1>, args: BuildProposeV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildProposeV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let proposal = Proposed { accounts: &ctx.accounts, remaining: &remaining, args: &args };

    finish(proposal.build(&mut build), build)
}

/// A proposal at the multisig's next index. The rent payer funds the transaction and the proposal.
struct Proposed<'p> {
    accounts: &'p BuildProposeV1,
    remaining: &'p [AccountView],
    args: &'p BuildProposeV1Args<'p>,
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

        if settings.transaction_index.checked_add(1) != Some(self.args.transaction_index) {
            return Err(Refusal::NotNextIndex.into());
        }

        let vault_seeds: [&[u8]; 4] = [b"multisig", multisig.address().as_ref(), b"vault", &[0]];
        let vault = build.program_address(&vault_seeds, &SQUADS).map_err(|error| Stop::Failed(error.into()))?;

        if vault != *accounts.vault.address() {
            return Err(Refusal::NotTheVault.into());
        }

        let vault = sdp_intents_spec::Address(vault.to_bytes());

        let Some(instructions) = self.stated_instructions(build, &vault)? else { return Ok(()) };
        let message = compile(&instructions, &vault)?;
        self.emit(build, &message)
    }

    /// The stated intent's instructions, or `None` once the build asked for the accounts of another
    /// round. The accounts of earlier rounds precede the last account, which is scratch or the rent
    /// payer.
    fn stated_instructions(
        &self,
        build: &mut Build<'_>,
        vault: &sdp_intents_spec::Address,
    ) -> core::result::Result<Option<Vec<BuiltInstruction>>, Stop> {
        let accounts = self.accounts;
        let earlier = self.remaining.split_last().map_or(&[][..], |(_, earlier)| earlier);
        let earlier_addresses: Vec<Address> = earlier.iter().map(|view| *view.address()).collect();
        build.require_accounts(&earlier_addresses).map_err(|error| Stop::Failed(error.into()))?;

        let named = [
            &accounts.multisig,
            &accounts.member,
            &accounts.transaction,
            &accounts.proposal,
            &accounts.interface,
            &accounts.implementation,
            &accounts.vault,
        ];
        let views: Vec<AccountView> =
            named.iter().map(|account| *account.account()).chain(earlier.iter().copied()).collect();
        let chain = ViewChain::borrow(&views)?;
        let documents =
            [chain.version(accounts.interface.address())?, chain.version(accounts.implementation.address())?];

        match build_stated(&chain, documents, self.args.intent, vault, self.args.stated_build)? {
            Resolved::Built(instructions) => Ok(Some(instructions)),
            Resolved::MoreAccounts(addresses) => {
                let addresses: Vec<Address> =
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
        let proposal_data = [&PROPOSAL_CREATE[..], &self.args.transaction_index.to_le_bytes(), &[0]].concat();
        let create = [
            Meta::writable(accounts.multisig.address()),
            Meta::writable(accounts.transaction.address()),
            Meta::signer(accounts.member.address()),
            Meta::rent_payer(),
            Meta::readonly(&SYSTEM),
        ];
        let proposal = [
            Meta::readonly(accounts.multisig.address()),
            Meta::writable(accounts.proposal.address()),
            Meta::signer(accounts.member.address()),
            Meta::rent_payer(),
            Meta::readonly(&SYSTEM),
        ];

        build.instruction(&SQUADS, &create, &create_data).map_err(|error| Stop::Failed(error.into()))?;
        build.instruction(&SQUADS, &proposal, &proposal_data).map_err(|error| Stop::Failed(error.into()))
    }
}
