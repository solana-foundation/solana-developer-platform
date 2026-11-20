//! The extra account meta list of the test transfer hook. It names three accounts, so the builder
//! needs one round for the list and one round for data:
//!
//! 1. `config`, a PDA of the hook with the seed `config`. Its data holds the treasury address.
//! 2. `counter`, writable, a PDA of the hook with the seed `counter` and the owner of the source,
//!    which is bytes 32 to 64 of the source's data. The hook adds one to it.
//! 3. `treasury`, the address at byte 0 of the data of `config`, which is `Execute` account 5.

use anchor_v2_testing::Signer;
use solana_address::Address;

use super::{Chain, HOOK_PROGRAM_ID};

/// The first 8 bytes of SHA-256 of `spl-transfer-hook-interface:execute`.
const EXECUTE_DISCRIMINATOR: [u8; 8] = [105, 37, 101, 197, 75, 251, 102, 26];
const FIXED: u8 = 0;
const HOOK_PDA: u8 = 1;
const ADDRESS_IN_DATA: u8 = 2;

pub struct HookAccounts {
    pub meta_list: Address,
    pub counter: Address,
    pub treasury: Address,
}

/// A meta after the three of [`install`].
pub enum ExtraMeta {
    /// A PDA of the hook with the seed `allow` and the destination's owner, which is bytes 32 to 64
    /// of the destination's data, as an allowlist hook derives it.
    DestinationOwnerPda,
    /// `address` as a signer.
    Signer(Address),
}

/// Writes the meta list, `config`, and `counter` for `mint`, as the hook's owner would.
pub fn install(chain: &mut Chain, mint: &Address) -> Result<HookAccounts, String> {
    install_with(chain, mint, &[])
}

/// [`install`], with `extra` after its three metas.
pub fn install_with(chain: &mut Chain, mint: &Address, extra: &[ExtraMeta]) -> Result<HookAccounts, String> {
    let (meta_list, _) = Address::find_program_address(&[b"extra-account-metas", mint.as_ref()], &HOOK_PROGRAM_ID);
    let (config, _) = Address::find_program_address(&[b"config"], &HOOK_PROGRAM_ID);
    let from = chain.wallets.from.pubkey();
    let (counter, _) = Address::find_program_address(&[b"counter", from.as_ref()], &HOOK_PROGRAM_ID);
    let treasury = Address::new_unique();

    let metas = [
        meta(HOOK_PDA, &[&[1, 6], &b"config"[..]].concat(), false),
        meta(HOOK_PDA, &[&[1, 7], &b"counter"[..], &[4, 0, 32, 32]].concat(), true),
        meta(ADDRESS_IN_DATA, &[2, 5, 0], false),
    ];
    let extra: Vec<Vec<u8>> = extra.iter().map(ExtraMeta::bytes).collect();
    let count = u32::try_from(metas.len().saturating_add(extra.len())).map_err(|error| error.to_string())?;
    let list = [&count.to_le_bytes()[..], &metas.concat(), &extra.concat()].concat();
    let list_len = u32::try_from(list.len()).map_err(|error| error.to_string())?;
    let meta_list_data = [&EXECUTE_DISCRIMINATOR[..], &list_len.to_le_bytes(), &list].concat();

    chain.set_account(meta_list, &HOOK_PROGRAM_ID, meta_list_data)?;
    chain.set_account(config, &HOOK_PROGRAM_ID, treasury.to_bytes().to_vec())?;
    chain.set_account(counter, &HOOK_PROGRAM_ID, vec![0; 8])?;

    Ok(HookAccounts { meta_list, counter, treasury })
}

/// The address that [`ExtraMeta::DestinationOwnerPda`] derives for the owner `to`.
pub fn allow_address(to: &Address) -> Address {
    Address::find_program_address(&[b"allow", to.as_ref()], &HOOK_PROGRAM_ID).0
}

impl ExtraMeta {
    fn bytes(&self) -> Vec<u8> {
        match self {
            Self::DestinationOwnerPda => meta(HOOK_PDA, &[&[1, 5], &b"allow"[..], &[4, 2, 32, 32]].concat(), false),
            Self::Signer(address) => signer_meta(FIXED, address.as_ref()),
        }
    }
}

/// A 35-byte `ExtraAccountMeta`: the discriminator, the 32-byte address config, and two flags.
fn meta(discriminator: u8, address_config: &[u8], is_writable: bool) -> Vec<u8> {
    let padding = vec![0; 32usize.saturating_sub(address_config.len())];

    [&[discriminator][..], address_config, &padding, &[0, u8::from(is_writable)]].concat()
}

fn signer_meta(discriminator: u8, address_config: &[u8]) -> Vec<u8> {
    [&[discriminator][..], address_config, &[1, 0]].concat()
}
