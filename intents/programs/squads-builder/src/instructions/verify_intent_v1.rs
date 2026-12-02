//! `verify_intent_v1`: the check that a vault transaction stores before each segment of an intent's
//! instructions (`DESIGN.md`, 4.7.1). Squads runs it as the vault, as a sibling of the segment. It
//! reads the stored message from the executing transaction's account, and calls the registry's
//! `check_intent` with the segment's instructions as data, so the registry stays the only verifier.
//!
//! Only Squads signs for the transaction's ephemeral signers, and only while it executes that
//! transaction. So the binding signer proves that the account that the check reads is the
//! transaction that runs, and a check stored in another transaction of the vault cannot point here.
//!
//! The accounts are the transaction, the binding signer, the registry, the stored message's lookup
//! tables, a stated flow's implementation version, then the accounts of `check_intent`: the vault as
//! both payers, the two indexes, the two versions, the chain, the guarded accounts, and every other
//! account that the segment names.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::cpi::invoke_with_slice;
use pinocchio::instruction::{InstructionAccount, InstructionView};
use sdp_intents_engine::{ExpandedCheck, StoredCheck};
use sdp_intents_render::stated_step_intent;
use sdp_intents_spec::builder::{IndexedHeaderV1, IndexedMetaV1, StepIntent};
use sdp_intents_spec::wire::PodU16;
use sdp_intents_spec::{AccountRole, Address as SpecAddress, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::error::VerifyError;
use crate::message::{LoadedInstruction, StoredMessage};
use crate::segments::{coverage, Coverage};
use crate::squads::{VaultTransaction, SQUADS};

const REGISTRY: Address = Address::new_from_array(REGISTRY_PROGRAM.0);
/// The vault as the fee payer and the rent payer, then the two indexes and the two versions.
const CHECK_FIXED_ACCOUNTS: usize = 6;
/// The Anchor discriminator of the registry's `check_intent`.
const CHECK_INTENT: [u8; 8] = [144, 135, 86, 67, 86, 27, 82, 192];

#[derive(Accounts)]
pub struct VerifyIntentV1 {
    pub transaction: UncheckedAccount,
    pub binding: Signer,
    #[account(address = REGISTRY @ VerifyError::WrongAccount)]
    pub registry: UncheckedAccount,
}

/// The stored check (`sdp_intents_engine::StoredCheck`), which references the instruction's
/// accounts.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct VerifyIntentV1Args<'a> {
    pub check: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<VerifyIntentV1>, args: VerifyIntentV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let own = [ctx.accounts.transaction.account(), ctx.accounts.binding.account(), ctx.accounts.registry.account()];
    let addresses: Vec<SpecAddress> =
        own.into_iter().chain(&remaining).map(|view| SpecAddress(view.address().to_bytes())).collect();
    let expanded = ExpandedCheck::read_argument(args.check, &addresses).map_err(|_| VerifyError::BadData)?;
    let args = expanded.check().map_err(|_| VerifyError::BadData)?;
    let (tables, rest) = remaining.split_at_checked(usize::from(args.tables)).ok_or(VerifyError::WrongAccount)?;
    let transaction = ctx.accounts.transaction.account();
    require!(transaction.owned_by(&SQUADS), VerifyError::WrongTransaction);

    let data = transaction.try_borrow()?;
    let stored = VaultTransaction::read(&data).map_err(|_| VerifyError::WrongTransaction)?;
    let address = SpecAddress(transaction.address().to_bytes());
    require!(stored.is_at(&address), VerifyError::WrongTransaction);

    let binding = stored.binding_signer(&address).map_err(|_| VerifyError::NotBound)?;
    require!(ctx.accounts.binding.address().as_array() == &binding.0, VerifyError::NotBound);

    let vault = stored.vault().map_err(|_| VerifyError::NotTheVault)?;
    let message = StoredMessage::read(stored.message)
        .and_then(|message| message.load(tables))
        .map_err(|_| VerifyError::WrongTransaction)?;
    let instructions = message.instructions().map_err(|_| VerifyError::WrongTransaction)?;
    let Ok(Coverage::Checked(segments)) = coverage(&instructions, Some(&binding)) else {
        return Err(VerifyError::Uncovered.into());
    };

    let step = segments.iter().position(|segment| segment.check == usize::from(args.at));
    let segment = step.and_then(|step| segments.get(step)).ok_or(VerifyError::Uncovered)?;
    let first = segments.first().and_then(|first| instructions.get(first.check)).ok_or(VerifyError::Uncovered)?;
    let first_accounts: Vec<SpecAddress> = first.accounts.iter().map(|key| key.address).collect();
    let first = ExpandedCheck::read(first.data, &first_accounts).map_err(|_| VerifyError::BadData)?;
    let first = first.check().map_err(|_| VerifyError::BadData)?;
    let checked = CheckedIntent::of(&args, first.witness, step, rest)?;

    let payers = checked.accounts.get(..2).ok_or(VerifyError::WrongAccount)?;
    require!(payers.iter().all(|payer| payer.address().as_array() == &vault.0), VerifyError::NotTheVault);

    let built = instructions.get(segment.span.clone()).ok_or(VerifyError::Uncovered)?;
    let passed = checked.accounts.get(CHECK_FIXED_ACCOUNTS..).ok_or(VerifyError::WrongAccount)?;
    let indexed = Segment { built, roles: args.roles, vault: &vault }.indexed(passed)?;

    call_check(checked.accounts, &check_data(&args, &checked.intent, &indexed)?)
}

/// The intent that the registry checks, and the accounts of `check_intent`.
struct CheckedIntent<'a> {
    intent: Vec<u8>,
    accounts: &'a [AccountView],
}

impl<'a> CheckedIntent<'a> {
    /// A stated flow's first check holds the flow's intent as its witness. Each of its checks then
    /// names the flow's implementation version before the accounts of `check_intent`, and derives
    /// its step's intent from the flow's.
    fn of(
        args: &StoredCheck<'_>,
        flow_intent: &[u8],
        step: Option<usize>,
        accounts: &'a [AccountView],
    ) -> Result<Self> {
        if flow_intent.is_empty() {
            return Ok(Self { intent: args.intent.to_vec(), accounts });
        }

        let (flow, accounts) = accounts.split_first().ok_or(VerifyError::WrongAccount)?;
        require!(flow.owned_by(&REGISTRY), VerifyError::WrongAccount);

        let flow = flow.try_borrow()?;
        let document = flow.get(VERSION_HEADER_LEN..).ok_or(VerifyError::WrongAccount)?;
        let position = step.and_then(|step| u8::try_from(step).ok()).ok_or(VerifyError::BadData)?;
        let tagged = StepIntent::read_tagged(args.intent).map_err(|_| VerifyError::BadData)?;
        let intent = stated_step_intent(document, flow_intent, position, tagged).map_err(|_| VerifyError::BadData)?;

        Ok(Self { intent: intent.into_owned(), accounts })
    }
}

/// The instructions of one segment, with the builder's role of each account.
struct Segment<'s, 'd> {
    built: &'s [LoadedInstruction<'d>],
    roles: &'s [u8],
    vault: &'s SpecAddress,
}

impl Segment<'_, '_> {
    /// The instructions in `check_intent`'s indexed layout, each account an index into `passed` and
    /// each role the builder's, once each role in the message holds the builder's.
    fn indexed(&self, passed: &[AccountView]) -> Result<Vec<u8>> {
        let stated = self.stated_roles()?;
        let index = |address: &SpecAddress| {
            let position = passed.iter().position(|view| view.address().as_array() == &address.0);

            position.and_then(|position| u8::try_from(position).ok()).ok_or(VerifyError::WrongAccount)
        };
        let count = u8::try_from(self.built.len()).map_err(|_| VerifyError::BadData)?;
        let mut roles = stated.iter();
        let mut bytes = alloc::vec![count];

        for instruction in self.built {
            let header = IndexedHeaderV1 {
                program: index(&instruction.program)?,
                num_accounts: u8::try_from(instruction.accounts.len()).map_err(|_| VerifyError::BadData)?,
                data_len: PodU16::new(u16::try_from(instruction.data.len()).map_err(|_| VerifyError::BadData)?),
            };
            bytes.extend_from_slice(bytemuck::bytes_of(&header));

            for key in &instruction.accounts {
                let role = roles.next().ok_or(VerifyError::BadData)?;
                let meta = IndexedMetaV1 { account: index(&key.address)?, role: u8::from(*role) };
                bytes.extend_from_slice(bytemuck::bytes_of(&meta));
            }

            bytes.extend_from_slice(instruction.data);
        }

        Ok(bytes)
    }

    /// The builder's roles, once each holds in the message. Squads gives each account its role in
    /// the whole message, so a write that another instruction raises holds here too. A raised
    /// signature fails, except the vault's: the vault pays for the segment, as a fee payer does.
    fn stated_roles(&self) -> Result<Vec<AccountRole>> {
        let keys = self.built.iter().flat_map(|instruction| &instruction.accounts);
        let roles = self.roles.iter().map(|role| AccountRole::try_from(*role).map_err(|_| VerifyError::BadData));
        let stated = roles.collect::<core::result::Result<Vec<_>, _>>()?;
        require!(stated.len() == keys.clone().count(), VerifyError::BadData);

        let signs = |address: &SpecAddress| {
            address == self.vault
                || keys.clone().zip(&stated).any(|(key, role)| key.address == *address && role.signer())
        };
        let holds = keys
            .clone()
            .zip(&stated)
            .all(|(key, role)| key.role.signer() == signs(&key.address) && (key.role.writable() || !role.writable()));
        require!(holds, VerifyError::WrongRole);

        Ok(stated)
    }
}

/// `check_intent`'s data: the stored check's fields, a layout with no snapshots, no checks, and no
/// expiry, and the indexed instructions. A stored intent has no witnesses and no labels.
fn check_data(args: &StoredCheck<'_>, intent: &[u8], instructions: &[u8]) -> Result<Vec<u8>> {
    let vec = |bytes: &[u8]| -> Result<Vec<u8>> {
        let len = u32::try_from(bytes.len()).map_err(|_| VerifyError::BadData)?;

        Ok([&len.to_le_bytes()[..], bytes].concat())
    };
    let rent_cap = 0u64.to_le_bytes();
    let counts = [args.guarded, 0, args.built, 0];
    let no_expiry = u64::MAX.to_le_bytes();

    Ok([
        &CHECK_INTENT[..],
        &vec(intent)?,
        &vec(args.outputs)?,
        &vec(args.bumps)?,
        &vec(args.builder_bumps)?,
        &rent_cap,
        &counts,
        &no_expiry,
        &[args.chain_len],
        &vec(instructions)?,
        &vec(&[])?,
        &[0],
    ]
    .concat())
}

/// Every account is readonly, and the vault keeps the signature that Squads gave it.
fn call_check(accounts: &[AccountView], data: &[u8]) -> Result<()> {
    let metas: Vec<InstructionAccount<'_>> =
        accounts.iter().map(|view| InstructionAccount::new(view.address(), false, view.is_signer())).collect();
    let instruction = InstructionView { program_id: &REGISTRY, accounts: &metas, data };

    invoke_with_slice(&instruction, accounts)
}
