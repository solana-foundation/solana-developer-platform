//! A proposal of the intent that the signer states, at the multisig's next index.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_builder::payer::{payer_for, SquadsV4};
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, Meta};
use sdp_intents_engine::{LookupTable, NO_EXPIRY};

use crate::checks_output;
use crate::compile::{compile, CheckedSegment, StoredAccounts, StoredFlow, StoredProposal};
use crate::message::active_table_addresses;
use crate::refusal::{finish, Refusal, Stop};
use crate::squads::{
    Multisig, BINDING_SIGNER, INITIATE, PROPOSAL_CREATE, SEED_EPHEMERAL_SIGNER, SEED_PREFIX, SQUADS,
    VAULT_TRANSACTION_CREATE,
};
use crate::stated_intent::{build_stated, Resolved, Versions};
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
/// the version accounts. `expires_at` is the Unix time after which the stored checks refuse to run.
/// The stored message loads keys from `lookup_tables`. `stated_build` is the planner's build of a
/// program recipe.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildProposeV1Args<'a> {
    pub transaction_index: u64,
    pub intent: &'a [u8],
    pub expires_at: Option<u64>,
    pub lookup_tables: Option<Vec<[u8; 32]>>,
    pub stated_build: &'a [u8],
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildProposeV1>, args: BuildProposeV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildProposeV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let proposal = Proposed { accounts: &ctx.accounts, remaining: &remaining, args: &args };

    finish(proposal.build(&mut build), build)
}

/// The segments of the stated intent, and whether it is a flow, whose intent the first check holds.
struct StatedSegments {
    segments: Vec<CheckedSegment>,
    flow: bool,
}

/// A lookup table's account, with its data borrowed while the proposal compiles.
struct TableAccount<'p> {
    view: &'p AccountView,
    data: Ref<'p, [u8]>,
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
        let vault = build.program_address(&vault_seeds, &SQUADS)?;

        if vault != *accounts.vault.address() {
            return Err(Refusal::NotTheVault.into());
        }

        let vault = sdp_intents_spec::Address(vault.to_bytes());
        let expires_at = self.expires_at()?;

        let Some(stated) = self.stated_segments(build, &vault)? else { return Ok(()) };
        let table_accounts = self.table_accounts()?;
        let tables = table_accounts
            .iter()
            .map(|table| {
                let addresses = active_table_addresses(table.view, &table.data)?;

                Ok(LookupTable { address: sdp_intents_spec::Address(table.view.address().to_bytes()), addresses })
            })
            .collect::<core::result::Result<Vec<_>, Refusal>>()?;
        let transaction = accounts.transaction.address();
        let binding_seeds: [&[u8]; 4] = [SEED_PREFIX, transaction.as_ref(), SEED_EPHEMERAL_SIGNER, &[BINDING_SIGNER]];
        let binding = build.program_address(&binding_seeds, &SQUADS)?;
        let flow = StoredFlow {
            intent: self.args.intent,
            implementation: sdp_intents_spec::Address(accounts.implementation.address().to_bytes()),
        };
        let proposal = StoredProposal {
            accounts: StoredAccounts {
                transaction: sdp_intents_spec::Address(transaction.to_bytes()),
                binding: sdp_intents_spec::Address(binding.to_bytes()),
                vault,
            },
            flow: stated.flow.then_some(flow),
            expires_at,
            tables: &tables,
        };
        let message = compile(&stated.segments, &proposal)?;
        build.output_bytes(checks_output::checked(expires_at).as_bytes())?;

        self.emit(build, &message)
    }

    fn table_addresses(&self) -> Vec<Address> {
        let tables = self.args.lookup_tables.as_deref().unwrap_or_default();

        tables.iter().map(|table| Address::new_from_array(*table)).collect()
    }

    /// Each lookup table's account, which an earlier round passed.
    fn table_accounts(&self) -> core::result::Result<Vec<TableAccount<'_>>, Stop> {
        let view = |address: &Address| self.remaining.iter().find(|view| view.address() == address);

        self.table_addresses()
            .iter()
            .map(|address| {
                let table = view(address).ok_or(Refusal::BadTable)?;

                Ok(TableAccount { view: table, data: table.try_borrow()? })
            })
            .collect()
    }

    /// The proposer's expiry, which must be in the future, or `NO_EXPIRY`.
    fn expires_at(&self) -> core::result::Result<u64, Stop> {
        let Some(expires_at) = self.args.expires_at else { return Ok(NO_EXPIRY) };
        let now = u64::try_from(Clock::get()?.unix_timestamp).map_err(|_| Refusal::Expired)?;

        match expires_at > now {
            true => Ok(expires_at),
            false => Err(Refusal::Expired.into()),
        }
    }

    /// The stated intent's segments, or `None` once the build asked for the accounts of another
    /// round. The accounts of earlier rounds precede the last account, which is scratch or the rent
    /// payer.
    fn stated_segments(
        &self,
        build: &mut Build<'_>,
        vault: &sdp_intents_spec::Address,
    ) -> core::result::Result<Option<StatedSegments>, Stop> {
        let accounts = self.accounts;
        let earlier = self.remaining.split_last().map_or(&[][..], |(_, earlier)| earlier);
        let earlier_addresses: Vec<Address> = earlier.iter().map(|view| *view.address()).collect();
        build.require_accounts(&earlier_addresses)?;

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
        let address = |account: &UncheckedAccount| sdp_intents_spec::Address(account.address().to_bytes());
        let versions =
            Versions { documents, addresses: [address(&accounts.interface), address(&accounts.implementation)] };
        let flow = sdp_intents_spec::Implementation::parse(documents[1])
            .and_then(|implementation| implementation.recipe())
            .is_ok_and(|kind| kind == sdp_intents_spec::RecipeKind::Flow);

        let tables = self.table_addresses();
        let missing_tables =
            tables.iter().filter(|table| chain.view(&sdp_intents_spec::Address(table.to_bytes())).is_none());

        match build_stated(&chain, versions, self.args.intent, vault, self.args.stated_build)? {
            Resolved::Built(segments) if missing_tables.clone().next().is_none() => {
                Ok(Some(StatedSegments { segments, flow }))
            }
            Resolved::Built(_) => {
                build.require_accounts(&missing_tables.copied().collect::<Vec<_>>())?;

                Ok(None)
            }
            Resolved::MoreAccounts(addresses) => {
                let addresses = addresses.iter().map(|address| Address::new_from_array(address.0));
                let addresses: Vec<Address> = addresses.chain(missing_tables.copied()).collect();
                build.require_accounts(&addresses)?;

                Ok(None)
            }
        }
    }

    fn emit(&self, build: &mut Build<'_>, message: &[u8]) -> core::result::Result<(), Stop> {
        let accounts = self.accounts;
        let message_len = u32::try_from(message.len()).map_err(|_| Refusal::TooLarge)?;
        // Vault 0, and one ephemeral signer: the binding signer of the stored checks.
        let create_data = [&VAULT_TRANSACTION_CREATE[..], &[0, 1], &message_len.to_le_bytes(), message, &[0]].concat();
        let proposal_data = [&PROPOSAL_CREATE[..], &self.args.transaction_index.to_le_bytes(), &[0]].concat();
        let rent_payer = Meta::writable_signer(&payer_for::<SquadsV4>());
        let create = [
            Meta::writable(accounts.multisig.address()),
            Meta::writable(accounts.transaction.address()),
            Meta::signer(accounts.member.address()),
            rent_payer,
            Meta::readonly(&SYSTEM),
        ];
        let proposal = [
            Meta::readonly(accounts.multisig.address()),
            Meta::writable(accounts.proposal.address()),
            Meta::signer(accounts.member.address()),
            rent_payer,
            Meta::readonly(&SYSTEM),
        ];

        build.instruction(&SQUADS, &create, &create_data)?;
        Ok(build.instruction(&SQUADS, &proposal, &proposal_data)?)
    }
}
