//! The ring program's addresses and instructions (`intents/programs/private-earn`).

use sha2::{Digest as _, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};

use sdp_intents_registry_client::{borsh_bytes, instruction_discriminator};

use crate::inner::CheckCall;

pub const PROGRAM: Address = Address::new_from_array(sdp_intents_bunker_text::PRIVATE_EARN_PROGRAM.0);
pub const POOL: Address = Address::from_str_const("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW");
pub const REGISTRY: Address = Address::from_str_const("9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp");
pub const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
const UPGRADEABLE_LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

/// The domain of the hash of `execute` and `execute_private`. `programs/private-earn/src/call.rs`
/// holds the same.
const EXECUTE_ACTION: &[u8] = b"sdp-ring/execute/v1";

pub fn ring_config() -> Address {
    Address::find_program_address(&[b"ring_auth"], &PROGRAM).0
}

/// The PDA that holds the program's float and runs every inner intent.
pub fn buffer() -> Address {
    Address::find_program_address(&[b"buffer"], &PROGRAM).0
}

pub fn program_data() -> Address {
    Address::find_program_address(&[PROGRAM.as_ref()], &UPGRADEABLE_LOADER).0
}

pub fn init_ring(upgrade_authority: &Address, protocol_config: &Address) -> Instruction {
    let accounts = vec![
        AccountMeta::new(*upgrade_authority, true),
        AccountMeta::new_readonly(program_data(), false),
        AccountMeta::new_readonly(*protocol_config, false),
        AccountMeta::new(ring_config(), false),
        AccountMeta::new_readonly(SYSTEM, false),
        AccountMeta::new_readonly(POOL, false),
    ];

    instruction("init_ring", &[], accounts)
}

fn declared() -> [Address; 3] {
    [buffer(), ring_config(), REGISTRY]
}

/// The `ring_data_hash` that the program accepts for an `execute` with `inner`.
pub fn execute_hash(pool_accounts: u8, inner: &CheckCall) -> [u8; 32] {
    call_hash(&declared(), pool_accounts, inner)
}

/// The `ring_data_hash` of a call with `inner` after the `declared` accounts, as `execute_hash` in
/// `programs/private-earn/src/call.rs` computes it.
pub(crate) fn call_hash(declared: &[Address], pool_accounts: u8, inner: &CheckCall) -> [u8; 32] {
    let hasher = Sha256::new().chain_update(EXECUTE_ACTION).chain_update([pool_accounts]).chain_update(&inner.data);
    let hasher = declared.iter().fold(hasher, |hasher, address| hasher.chain_update(address));

    inner.accounts.iter().fold(hasher, |hasher, meta| hasher.chain_update(meta.pubkey)).finalize().into()
}

/// The pool's accounts come as the `ring_transact` instruction to the ring program lists them, so
/// the ring's config is not a signer of the transaction, and neither is the buffer, which the
/// program signs for.
pub fn execute(pool: &[AccountMeta], spend: &[u8], inner: &CheckCall) -> Option<Instruction> {
    let declared = declared().map(|address| AccountMeta::new_readonly(address, false));
    let pool_metas = program_signed(pool, [buffer()]);
    let accounts = declared.into_iter().chain(pool_metas).chain(inner.accounts.iter().cloned()).collect();
    let pool_accounts = [u8::try_from(pool.len()).ok()?];

    Some(instruction("execute", &[&pool_accounts, &borsh_bytes(spend)?, &borsh_bytes(&inner.data)?], accounts))
}

/// The pool's accounts as the transaction passes them: the program signs for `program_signers`.
pub(crate) fn program_signed<const N: usize>(
    pool: &[AccountMeta],
    program_signers: [Address; N],
) -> impl Iterator<Item = AccountMeta> + '_ {
    pool.iter().map(move |meta| AccountMeta {
        is_signer: meta.is_signer && !program_signers.contains(&meta.pubkey),
        ..meta.clone()
    })
}

pub(crate) fn instruction(name: &str, args: &[&[u8]], accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id: PROGRAM, accounts, data: [&instruction_discriminator(name)[..], &args.concat()].concat() }
}
