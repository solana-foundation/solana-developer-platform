//! The ring program's addresses and instructions (`intents/programs/private-earn`).

use sha2::{Digest as _, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};

use crate::inner::CheckCall;

pub const PROGRAM: Address = Address::from_str_const("7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t");
pub const POOL: Address = Address::from_str_const("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW");
pub const REGISTRY: Address = Address::from_str_const("9sgttDZ2vnzb85HWuQbx8vy6Boga32zpP5QRZ7UtbWpp");
pub const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
const UPGRADEABLE_LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

/// The domain of `execute`'s hash. `programs/private-earn/src/execute.rs` holds the same.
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

/// The `ring_data_hash` that the program accepts for an `execute` with `inner`, as `execute_hash`
/// in `programs/private-earn/src/execute.rs` computes it.
pub fn execute_hash(pool_accounts: u8, inner: &CheckCall) -> [u8; 32] {
    let hasher = Sha256::new().chain_update(EXECUTE_ACTION).chain_update([pool_accounts]).chain_update(&inner.data);
    let hasher = declared().iter().fold(hasher, |hasher, address| hasher.chain_update(address));

    inner.accounts.iter().fold(hasher, |hasher, meta| hasher.chain_update(meta.pubkey)).finalize().into()
}

/// The pool's accounts come as the `ring_transact` instruction to the ring program lists them, so
/// the ring's config is not a signer of the transaction, and neither is the buffer, which the
/// program signs for.
pub fn execute(pool: &[AccountMeta], spend: &[u8], inner: &CheckCall) -> Option<Instruction> {
    let buffer = buffer();
    let declared = declared().map(|address| AccountMeta::new_readonly(address, false));
    let pool_metas =
        pool.iter().map(|meta| AccountMeta { is_signer: meta.is_signer && meta.pubkey != buffer, ..meta.clone() });
    let accounts = declared.into_iter().chain(pool_metas).chain(inner.accounts.iter().cloned()).collect();
    let pool_accounts = [u8::try_from(pool.len()).ok()?];

    Some(instruction("execute", &[&pool_accounts, &vec_bytes(spend)?, &vec_bytes(&inner.data)?], accounts))
}

fn vec_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let len = u32::try_from(bytes.len()).ok()?;

    Some([&len.to_le_bytes()[..], bytes].concat())
}

fn instruction(name: &str, args: &[&[u8]], accounts: Vec<AccountMeta>) -> Instruction {
    let digest: [u8; 32] = Sha256::digest(format!("global:{name}").as_bytes()).into();
    let discriminator = digest.get(..8).unwrap_or_default();

    Instruction { program_id: PROGRAM, accounts, data: [&[discriminator][..], args].concat().concat() }
}
