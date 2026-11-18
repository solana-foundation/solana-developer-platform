//! A proposal of the intent that the signer states, at the multisig's next index.

use anchor_lang::prelude::*;
use sdp_intents_builder::{Build, Meta};

use crate::refusal::{Refusal, Stop};
use crate::squads::{Multisig, INITIATE, SQUADS};
use crate::{propose, BuildProposeV1, PROPOSAL_CREATE, SYSTEM_PROGRAM, VAULT_TRANSACTION_CREATE};

/// A proposal at the multisig's next index. The rent payer funds the transaction and the proposal.
pub(crate) struct Proposed<'p> {
    pub(crate) accounts: &'p BuildProposeV1,
    pub(crate) remaining: &'p [AccountView],
    pub(crate) transaction_index: u64,
    pub(crate) intent: &'p [u8],
    pub(crate) stated_build: &'p [u8],
}

impl Proposed<'_> {
    pub(crate) fn build(&self, build: &mut Build<'_>) -> core::result::Result<(), Stop> {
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
