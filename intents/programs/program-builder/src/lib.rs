//! The builder of `solana.org/bpf-upgrade` and `solana.org/program-metadata-idl` (`idl.rs`).
//! `build_upgrade_v1` returns the upgradeable loader's
//! `Upgrade` of a program from a buffer, which swaps the program's executable for the buffer's. Its
//! outputs are what a signer needs to know what runs next:
//!
//! - The executable hash: the SHA-256 of the buffer's executable with its trailing zeros trimmed, as
//!   `solana-verify get-program-hash` computes it. The builder reads the buffer, so the hash is the
//!   bytes that the upgrade installs.
//! - The repository and the commit that the authority's verify record names, at the PDA of
//!   `"otter_verify"`, the authority, and the program. The record is the authority's claim. A verified
//!   build service rebuilds the commit and compares its hash with the executable hash.

use anchor_lang::prelude::*;
use pinocchio::account::AccountView;
use sdp_intents_builder::{Build, Meta};

extern crate alloc;

mod idl;
mod refusal;

pub use refusal::Refusal;

use crate::refusal::Stop;

declare_id!("Ecgr4K3WxTw2DCXZ592LjkHTS9vuU2vVqW4QNEoeMSwq");

const LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
const VERIFY_PROGRAM: Address = Address::from_str_const("verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC");
const RENT_SYSVAR: Address = Address::from_str_const("SysvarRent111111111111111111111111111111111");
const CLOCK_SYSVAR: Address = Address::from_str_const("SysvarC1ock11111111111111111111111111111111");
/// The loader's `Upgrade`, a `u32` variant.
const UPGRADE: [u8; 4] = [3, 0, 0, 0];
/// `BuildParams` of the verify program.
const BUILD_PARAMS_DISCRIMINATOR: [u8; 8] = [0xce, 0x65, 0xc2, 0x88, 0x87, 0x71, 0x73, 0x0c];

/// The loader's account states: a buffer's variant and authority come before its executable, a
/// program's variant before its program data's address, and a program data's variant and slot
/// before its authority.
const BUFFER: u32 = 1;
const PROGRAM: u32 = 2;
pub(crate) const PROGRAM_DATA: u32 = 3;
const BUFFER_HEADER: usize = 4 + 1 + 32;
pub(crate) const PROGRAM_DATA_AUTHORITY: usize = 4 + 8;

#[program]
pub mod program_builder {
    use super::*;

    pub fn build_upgrade_v1(ctx: &mut Context<BuildUpgradeV1>, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildUpgradeV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        match upgrade(&mut build, &ctx.accounts) {
            Ok(()) => Ok(build.finish()?),
            Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
            Err(Stop::Failed(error)) => Err(error),
        }
    }

    pub fn build_set_idl_v1(ctx: &mut Context<BuildSetIdlV1>, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildSetIdlV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;
        let accounts = idl::IdlAccounts {
            authority: ctx.accounts.authority.account(),
            program: ctx.accounts.program.account(),
            buffer: ctx.accounts.buffer.account(),
            metadata: ctx.accounts.metadata.account(),
            program_data: ctx.accounts.program_data.account(),
        };

        match idl::set_idl(&mut build, &accounts) {
            Ok(()) => Ok(build.finish()?),
            Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
            Err(Stop::Failed(error)) => Err(error),
        }
    }
}

#[derive(Accounts)]
pub struct BuildSetIdlV1 {
    pub authority: UncheckedAccount,
    pub program: UncheckedAccount,
    pub buffer: UncheckedAccount,
    pub metadata: UncheckedAccount,
    pub program_data: UncheckedAccount,
}

#[derive(Accounts)]
pub struct BuildUpgradeV1 {
    pub authority: UncheckedAccount,
    pub program: UncheckedAccount,
    pub buffer: UncheckedAccount,
    pub spill: UncheckedAccount,
    pub program_data: UncheckedAccount,
    pub verify_record: UncheckedAccount,
}

fn upgrade(build: &mut Build<'_>, accounts: &BuildUpgradeV1) -> core::result::Result<(), Stop> {
    let authority = accounts.authority.address();
    let [program, buffer, program_data] =
        [&accounts.program, &accounts.buffer, &accounts.program_data].map(|account| account.account());

    if [program, buffer, program_data].iter().any(|account| !account.owned_by(&LOADER)) {
        return Err(Refusal::NotUpgradeable.into());
    }

    let program_bytes = program.try_borrow()?;
    let names_data = state(&program_bytes, PROGRAM)?.get(..32) == Some(program_data.address().as_ref());

    if !names_data {
        return Err(Refusal::NotUpgradeable.into());
    }

    let data_bytes = program_data.try_borrow()?;
    let data_authority = data_bytes.get(PROGRAM_DATA_AUTHORITY..).and_then(authority_of);

    if state(&data_bytes, PROGRAM_DATA).is_err() || data_authority != Some(authority.as_array()) {
        return Err(Refusal::NotTheAuthority.into());
    }

    let buffer_bytes = buffer.try_borrow()?;
    let buffer_authority = buffer_bytes.get(4..).and_then(authority_of);

    if state(&buffer_bytes, BUFFER).is_err() || buffer_authority != Some(authority.as_array()) {
        return Err(Refusal::BufferAuthority.into());
    }

    let executable = buffer_bytes.get(BUFFER_HEADER..).ok_or(Refusal::NotUpgradeable)?;
    let end = executable.iter().rposition(|byte| *byte != 0).map_or(0, |last| last.saturating_add(1));
    let hash = solana_sha256_hasher::hashv(&[executable.get(..end).unwrap_or_default()]).to_bytes();
    let record = VerifyRecord::read(accounts.verify_record.account());

    build.output(&borsh_bytes(&hash)?);
    build.output(&borsh_bytes(record.repository.as_bytes())?);
    build.output(&borsh_bytes(record.commit.as_bytes())?);

    let metas = [
        Meta::writable(program_data.address()),
        Meta::writable(program.address()),
        Meta::writable(buffer.address()),
        Meta::writable(accounts.spill.address()),
        Meta::readonly(&RENT_SYSVAR),
        Meta::readonly(&CLOCK_SYSVAR),
        Meta::signer(authority),
    ];

    build.instruction(&LOADER, &metas, &UPGRADE).map_err(|error| Stop::Failed(error.into()))
}

/// The loader account's bytes after its `u32` variant, when the variant is `expected`.
pub(crate) fn state(bytes: &[u8], expected: u32) -> core::result::Result<&[u8], Refusal> {
    let (variant, rest) = bytes.split_first_chunk::<4>().ok_or(Refusal::NotUpgradeable)?;

    match u32::from_le_bytes(*variant) == expected {
        true => Ok(rest),
        false => Err(Refusal::NotUpgradeable),
    }
}

/// An `Option<Pubkey>` that is set.
pub(crate) fn authority_of(bytes: &[u8]) -> Option<&[u8; 32]> {
    let (tag, key) = bytes.split_first()?;

    (*tag == 1).then(|| key.first_chunk::<32>()).flatten()
}

pub(crate) fn borsh_bytes(bytes: &[u8]) -> core::result::Result<alloc::vec::Vec<u8>, Refusal> {
    let len = u32::try_from(bytes.len()).map_err(|_| Refusal::NotUpgradeable)?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}

/// What the authority's verify record names, or `none` when it has none.
struct VerifyRecord {
    repository: alloc::string::String,
    commit: alloc::string::String,
}

impl VerifyRecord {
    /// The record's program, its signer, and its version come before the repository and the commit.
    fn read(view: &AccountView) -> Self {
        let none = || Self { repository: "none".into(), commit: "none".into() };

        if !view.owned_by(&VERIFY_PROGRAM) {
            return none();
        }

        let Ok(data) = view.try_borrow() else { return none() };
        let Some(rest) = data.strip_prefix(&BUILD_PARAMS_DISCRIMINATOR).and_then(|rest| rest.get(64..)) else {
            return none();
        };
        let mut rest = rest;
        let mut text = || {
            let (len, tail) = rest.split_first_chunk::<4>()?;
            let (bytes, tail) = tail.split_at_checked(usize::try_from(u32::from_le_bytes(*len)).ok()?)?;
            rest = tail;

            core::str::from_utf8(bytes).ok().filter(|text| text.bytes().all(|byte| (b' '..=b'~').contains(&byte)))
        };
        let parsed = text().and_then(|_version| Some((text()?.into(), text()?.into())));

        match parsed {
            Some((repository, commit)) => Self { repository, commit },
            None => none(),
        }
    }
}
