//! The IDL of a program in the program metadata program: the canonical metadata account at the PDA of
//! the program and the seed `"idl"`. `SetData` copies a buffer's bytes into it, and keeps its
//! encoding, compression, and format. The message names the SHA-256 of the bytes that it stores,
//! with that format, so a signer compares them with the file that they wrote to the buffer.
//!
//! The signer must hold the buffer's authority too. The message names the hash of the buffer's bytes
//! when it is planned, and only the buffer's authority can change those bytes before the set lands.
//!
//! A metadata account's 96-byte header holds a discriminator, the program, an authority that is all
//! zeros when unset, the mutable and canonical flags, the seed, the encoding, the compression, the
//! format, the data source, the data length, and padding.

use alloc::format;
use alloc::string::String;

use anchor_lang::prelude::*;
use sdp_intents_builder::{Build, Meta};

use crate::borsh_bytes;
use crate::loader::{authority_of, state, PROGRAM_DATA, PROGRAM_DATA_AUTHORITY};
use crate::refusal::{finish, Refusal, Stop};

const PROGRAM_METADATA: Address = Address::from_str_const("ProgM6JCCvbYkfKqJYHePx4xxSUSqJp7rh8Lyv7nk7S");
const HEADER_LEN: usize = 96;
const BUFFER: u8 = 1;
const METADATA: u8 = 2;
const PROGRAM: core::ops::Range<usize> = 1..33;
const AUTHORITY: core::ops::Range<usize> = 33..65;
const MUTABLE: usize = 65;
const CANONICAL: usize = 66;
const ENCODING: core::ops::Range<usize> = 83..86;
/// `SetData`, then the encoding, the compression, the format, and a direct data source, which takes
/// the bytes from the buffer.
const SET_DATA: u8 = 3;
const DIRECT: u8 = 0;

#[derive(Accounts)]
pub struct BuildSetIdlV1 {
    pub authority: UncheckedAccount,
    pub program: UncheckedAccount,
    pub buffer: UncheckedAccount,
    pub metadata: UncheckedAccount,
    pub program_data: UncheckedAccount,
}

pub(crate) fn handler(ctx: &mut Context<BuildSetIdlV1>, bumps: &[u8]) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildSetIdlV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

    finish(set_idl(&mut build, &ctx.accounts), build)
}

/// The authority is the metadata account's own, or the program's upgrade authority for a canonical
/// account, as the program metadata program decides.
fn set_idl(build: &mut Build<'_>, accounts: &BuildSetIdlV1) -> core::result::Result<(), Stop> {
    if !accounts.metadata.owned_by(&PROGRAM_METADATA) || !accounts.buffer.owned_by(&PROGRAM_METADATA) {
        return Err(Refusal::NotMetadata.into());
    }

    let metadata = accounts.metadata.try_borrow()?;
    let names_program = metadata.get(PROGRAM) == Some(accounts.program.address().as_ref());

    if metadata.first() != Some(&METADATA) || !names_program || metadata.get(MUTABLE) != Some(&1) {
        return Err(Refusal::NotMetadata.into());
    }

    let own_authority = metadata.get(AUTHORITY) == Some(accounts.authority.address().as_ref());
    let upgrade_authority = metadata.get(CANONICAL) == Some(&1) && upgrades(accounts)?;

    if !own_authority && !upgrade_authority {
        return Err(Refusal::NotTheAuthority.into());
    }

    let buffer = accounts.buffer.try_borrow()?;

    if buffer.get(AUTHORITY) != Some(accounts.authority.address().as_ref()) {
        return Err(Refusal::BufferAuthority.into());
    }

    let idl = match buffer.first() {
        Some(&BUFFER) => buffer.get(HEADER_LEN..).ok_or(Refusal::NotMetadata)?,
        _ => return Err(Refusal::NotMetadata.into()),
    };
    let [encoding, compression, format] =
        *metadata.get(ENCODING).and_then(|bytes| bytes.first_chunk::<3>()).ok_or(Refusal::NotMetadata)?;

    build.output(&borsh_bytes(&solana_sha256_hasher::hashv(&[idl]).to_bytes())?);
    build.output(&borsh_bytes(describe(encoding, compression, format).as_bytes())?);

    let metas = [
        Meta::writable(accounts.metadata.address()),
        Meta::signer(accounts.authority.address()),
        Meta::readonly(accounts.buffer.address()),
        Meta::readonly(accounts.program.address()),
        Meta::readonly(accounts.program_data.address()),
    ];
    let data = [SET_DATA, encoding, compression, format, DIRECT];

    build.instruction(&PROGRAM_METADATA, &metas, &data).map_err(|error| Stop::Failed(error.into()))
}

fn upgrades(accounts: &BuildSetIdlV1) -> core::result::Result<bool, Stop> {
    let data = accounts.program_data.try_borrow()?;
    let authority = data.get(PROGRAM_DATA_AUTHORITY..).and_then(authority_of);

    Ok(state(&data, PROGRAM_DATA).is_ok() && authority == Some(accounts.authority.address().as_array()))
}

/// The stored bytes' format, such as `json, zlib, utf8`.
fn describe(encoding: u8, compression: u8, format: u8) -> String {
    let format = ["none", "json", "yaml", "toml"].get(usize::from(format)).copied().unwrap_or("unknown");
    let compression = ["none", "gzip", "zlib"].get(usize::from(compression)).copied().unwrap_or("unknown");
    let encoding = ["none", "utf8", "base58", "base64"].get(usize::from(encoding)).copied().unwrap_or("unknown");

    format!("{format}, compression {compression}, encoding {encoding}")
}
