//! The ring program's private instructions (`programs/private-earn`), which a build
//! with the `private` feature has.

use sha2::{Digest as _, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};

use crate::inner::CheckCall;
use crate::program::{buffer, ring_config, PROGRAM, REGISTRY, SYSTEM};

/// The domain of `execute`'s hash, which `execute_private` shares.
const EXECUTE_ACTION: &[u8] = b"sdp-ring/execute/v1";
/// The account of the user tree: its discriminator, the next index, the next root's slot, the empty
/// subtrees, and the frontier, then the kept roots as a `u32` count and the roots.
const ROOTS_LEN_OFFSET: usize = 8 + 4 + 2 + 32 * 20 * 2;
const USER_REGISTRY: Address = Address::from_str_const("regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ");
const USER_RECORD_SEED: &[u8] = b"zolana/registry/v0";
const SLOT_HASHES: Address = Address::from_str_const("SysvarS1otHashes111111111111111111111111111");

/// The PDA that owns every bunker owner's notes.
pub fn shared_owner() -> Address {
    Address::find_program_address(&[b"owner"], &PROGRAM).0
}

/// The account of the user tree.
pub fn users() -> Address {
    Address::find_program_address(&[b"users"], &PROGRAM).0
}

/// The roots that the user tree's account keeps, in no order.
pub fn known_roots(users_data: &[u8]) -> Result<Vec<[u8; 32]>, String> {
    let too_short = || "the user tree's account is too short".to_owned();
    let tail = users_data.get(ROOTS_LEN_OFFSET..).ok_or_else(too_short)?;
    let (len, roots) = tail.split_first_chunk::<4>().ok_or_else(too_short)?;
    let len = usize::try_from(u32::from_le_bytes(*len)).map_err(|_| too_short())?;

    roots.as_chunks::<32>().0.get(..len).map(<[[u8; 32]]>::to_vec).ok_or_else(too_short)
}

pub fn init_users(payer: &Address) -> Instruction {
    let accounts = vec![
        AccountMeta::new(*payer, true),
        AccountMeta::new(users(), false),
        AccountMeta::new_readonly(SYSTEM, false),
    ];

    instruction("init_users", &[], accounts)
}

pub fn register(leaf: &[u8; 32], proof: &[u8; 256]) -> Option<Instruction> {
    Some(instruction("register", &[leaf, &vec_bytes(proof)?], vec![AccountMeta::new(users(), false)]))
}

/// `pool` holds the `ring_transact` accounts, `private` the spend's proof, the user tree's root, and
/// the recovery records, and `recent` the slot that the text names.
pub fn shield_private(pool: &[AccountMeta], spend: &[u8], private: &[u8], recent: u64) -> Option<Instruction> {
    let declared =
        [shared_owner(), ring_config(), users(), SLOT_HASHES].map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.into_iter().chain(program_signed(pool)).collect();
    let args: [&[u8]; 3] = [&vec_bytes(spend)?, &vec_bytes(private)?, &recent.to_le_bytes()];

    Some(instruction("shield_private", &args, accounts))
}

/// `recipient_record` is the recipient's record in the pool's user registry.
pub fn transfer_private(
    pool: &[AccountMeta],
    spend: &[u8],
    private: &[u8],
    recipient_record: &Address,
    recent: u64,
) -> Option<Instruction> {
    let declared = [shared_owner(), ring_config(), users(), *recipient_record, SLOT_HASHES]
        .map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.into_iter().chain(program_signed(pool)).collect();
    let args: [&[u8]; 3] = [&vec_bytes(spend)?, &vec_bytes(private)?, &recent.to_le_bytes()];

    Some(instruction("transfer_private", &args, accounts))
}

/// The record of `owner` in the pool's user registry.
pub fn user_record(owner: &Address) -> Address {
    Address::find_program_address(&[USER_RECORD_SEED, owner.as_ref()], &USER_REGISTRY).0
}

/// `recent` is the slot that the text names. The SlotHashes sysvar follows the declared accounts,
/// and the action hash leaves it out, because the program checks its address.
pub fn execute_private(
    pool: &[AccountMeta],
    spend: &[u8],
    inner: &CheckCall,
    private: &[u8],
    recent: u64,
) -> Option<Instruction> {
    let declared = declared().into_iter().chain([SLOT_HASHES]).map(|address| AccountMeta::new_readonly(address, false));
    let accounts = declared.chain(program_signed(pool)).chain(inner.accounts.iter().cloned()).collect();
    let pool_accounts = [u8::try_from(pool.len()).ok()?];
    let args: [&[u8]; 5] =
        [&pool_accounts, &vec_bytes(spend)?, &vec_bytes(&inner.data)?, &vec_bytes(private)?, &recent.to_le_bytes()];

    Some(instruction("execute_private", &args, accounts))
}

/// The `ring_data_hash` that `execute_private` accepts for `inner`, as `execute_hash` in
/// `programs/private-earn/src/call.rs` computes it with the five declared accounts.
pub fn execute_private_hash(pool_accounts: u8, inner: &CheckCall) -> [u8; 32] {
    let hasher = Sha256::new().chain_update(EXECUTE_ACTION).chain_update([pool_accounts]).chain_update(&inner.data);
    let hasher = declared().iter().fold(hasher, |hasher, address| hasher.chain_update(address));

    inner.accounts.iter().fold(hasher, |hasher, meta| hasher.chain_update(meta.pubkey)).finalize().into()
}

fn declared() -> [Address; 5] {
    [buffer(), ring_config(), REGISTRY, shared_owner(), users()]
}

/// The pool's accounts as the transaction passes them: the program signs for the buffer and the
/// shared owner.
fn program_signed(pool: &[AccountMeta]) -> impl Iterator<Item = AccountMeta> + '_ {
    let signed_by_program = [buffer(), shared_owner()];

    pool.iter().map(move |meta| AccountMeta {
        is_signer: meta.is_signer && !signed_by_program.contains(&meta.pubkey),
        ..meta.clone()
    })
}

pub(crate) fn discriminator(name: &str) -> [u8; 8] {
    let digest: [u8; 32] = Sha256::digest(format!("global:{name}").as_bytes()).into();
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

fn vec_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let len = u32::try_from(bytes.len()).ok()?;

    Some([&len.to_le_bytes()[..], bytes].concat())
}

fn instruction(name: &str, args: &[&[u8]], accounts: Vec<AccountMeta>) -> Instruction {
    Instruction { program_id: PROGRAM, accounts, data: [&discriminator(name)[..], &args.concat()].concat() }
}
