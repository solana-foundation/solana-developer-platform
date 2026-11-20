//! The ring program's private instructions (`programs/private-earn`), which a build
//! with the `private` feature has.

use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};

use sdp_intents_registry_client::borsh_bytes;

use super::prove::PROOF_LEN;
use crate::inner::CheckCall;
use crate::program::{buffer, call_hash, instruction, program_signed, ring_config, PROGRAM, REGISTRY, SYSTEM};

/// A registration's account: its discriminator, the leaf, then the root that the leaf made.
const REGISTRATION_ROOT: std::ops::Range<usize> = 40..72;
const USER_REGISTRY: Address = Address::from_str_const("regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ");
const USER_RECORD_SEED: &[u8] = b"zolana/registry/v0";
pub(crate) const SLOT_HASHES: Address = Address::from_str_const("SysvarS1otHashes111111111111111111111111111");

/// The PDA that owns every bunker owner's notes.
pub fn shared_owner() -> Address {
    Address::find_program_address(&[b"owner"], &PROGRAM).0
}

/// The account of the user tree.
pub fn users() -> Address {
    Address::find_program_address(&[b"users"], &PROGRAM).0
}

/// The registration of `leaf`, which keeps the root that the leaf made.
pub fn registration(leaf: &[u8; 32]) -> Address {
    Address::find_program_address(&[b"registration", leaf], &PROGRAM).0
}

/// The root that a registration's account keeps.
pub fn kept_root(registration_data: &[u8]) -> Result<[u8; 32], String> {
    registration_data
        .get(REGISTRATION_ROOT)
        .and_then(|root| root.try_into().ok())
        .ok_or_else(|| "the registration's account is too short".to_owned())
}

pub fn init_users(payer: &Address) -> Instruction {
    let accounts = vec![
        AccountMeta::new(*payer, true),
        AccountMeta::new(users(), false),
        AccountMeta::new_readonly(SYSTEM, false),
    ];

    instruction("init_users", &[], accounts)
}

/// `payer` signs, and pays the rent of the leaf's registration.
pub fn register(payer: &Address, leaf: &[u8; 32], proof: &[u8; PROOF_LEN]) -> Option<Instruction> {
    let accounts = vec![
        AccountMeta::new(*payer, true),
        AccountMeta::new(users(), false),
        AccountMeta::new(registration(leaf), false),
        AccountMeta::new_readonly(SYSTEM, false),
    ];

    Some(instruction("register", &[leaf, &borsh_bytes(proof)?], accounts))
}

/// `pool` holds the `ring_transact` accounts, `private` the spend's proof, the user tree's root, and
/// the recovery records, `root_registration` the registration that keeps that root
/// ([`crate::bunker::witness::SpendWitness::root_registration`]), and `recent` the slot that the
/// text names.
pub fn shield_private(
    pool: &[AccountMeta],
    spend: &[u8],
    private: &[u8],
    root_registration: &Address,
    recent: u64,
) -> Option<Instruction> {
    let declared = [shared_owner(), ring_config(), *root_registration, SLOT_HASHES]
        .map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.into_iter().chain(private_pool_accounts(pool)).collect();
    let args: [&[u8]; 3] = [&borsh_bytes(spend)?, &borsh_bytes(private)?, &recent.to_le_bytes()];

    Some(instruction("shield_private", &args, accounts))
}

/// `recipient_record` is the recipient's record in the pool's user registry.
pub fn transfer_private(
    pool: &[AccountMeta],
    spend: &[u8],
    private: &[u8],
    root_registration: &Address,
    recipient_record: &Address,
    recent: u64,
) -> Option<Instruction> {
    let declared = [shared_owner(), ring_config(), *root_registration, *recipient_record, SLOT_HASHES]
        .map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.into_iter().chain(private_pool_accounts(pool)).collect();
    let args: [&[u8]; 3] = [&borsh_bytes(spend)?, &borsh_bytes(private)?, &recent.to_le_bytes()];

    Some(instruction("transfer_private", &args, accounts))
}

/// The record of `owner` in the pool's user registry.
pub fn user_record(owner: &Address) -> Address {
    Address::find_program_address(&[USER_RECORD_SEED, owner.as_ref()], &USER_REGISTRY).0
}

/// `recent` is the slot that the text names. The root's registration and the SlotHashes sysvar
/// follow the declared accounts. The action hash leaves both out: the proof binds the root, and the
/// program checks the sysvar's address.
pub fn execute_private(
    pool: &[AccountMeta],
    spend: &[u8],
    inner: &CheckCall,
    private: &[u8],
    root_registration: &Address,
    recent: u64,
) -> Option<Instruction> {
    let declared = declared()
        .into_iter()
        .chain([*root_registration, SLOT_HASHES])
        .map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.chain(private_pool_accounts(pool)).chain(inner.accounts.iter().cloned()).collect();
    let pool_accounts = [u8::try_from(pool.len()).ok()?];
    let args: [&[u8]; 5] = [
        &pool_accounts,
        &borsh_bytes(spend)?,
        &borsh_bytes(&inner.data)?,
        &borsh_bytes(private)?,
        &recent.to_le_bytes(),
    ];

    Some(instruction("execute_private", &args, accounts))
}

/// The `ring_data_hash` that `execute_private` accepts for `inner`, with the declared accounts.
pub fn execute_private_hash(pool_accounts: u8, inner: &CheckCall) -> [u8; 32] {
    call_hash(&declared(), pool_accounts, inner)
}

fn declared() -> [Address; 4] {
    [buffer(), ring_config(), REGISTRY, shared_owner()]
}

/// The pool's accounts as the transaction passes them: the program signs for the buffer and the
/// shared owner.
fn private_pool_accounts(pool: &[AccountMeta]) -> impl Iterator<Item = AccountMeta> + '_ {
    program_signed(pool, [buffer(), shared_owner()])
}
