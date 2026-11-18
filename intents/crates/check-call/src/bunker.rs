//! A bunker (`programs/bunker`): a wallet that its owner controls by signing the text of an intent.
//! A plan of one intent, whose signer input is the bunker's vault, becomes the bunker's `execute`.
//! The plan's request names the owner (`PlanRequest::bunker_owner`), so its text calls the vault
//! `your bunker vault`, as the registry renders it for the bunker. The owner signs
//! [`BunkerCall::text`], and anyone sends [`signed_transaction`], which carries that signature in an
//! Ed25519 instruction and pays the fees.

use sdp_intents_planner::{AccountMeta, Budget, Instruction, Plan, Transaction, REGISTRY_PROGRAM};

use crate::check_call::{CheckCall, CheckInstruction};
pub use sdp_intents_render::RecentSlot;
use sdp_intents_spec::{AccountRole, Address};
use sha2::{Digest as _, Sha256};

pub use sdp_intents_render::BUNKER_PROGRAM;
const ED25519_PROGRAM: Address =
    spec(solana_address::Address::from_str_const("Ed25519SigVerify111111111111111111111111111"));
const INSTRUCTIONS_SYSVAR: Address =
    spec(solana_address::Address::from_str_const("Sysvar1nstructions1111111111111111111111111"));
pub const SLOT_HASHES_SYSVAR: Address =
    spec(solana_address::Address::from_str_const("SysvarS1otHashes111111111111111111111111111"));
const SYSTEM_PROGRAM: Address = Address([0; 32]);

/// The nonce follows the discriminator and the owner in a bunker's account.
const NONCE_OFFSET: usize = 8 + 32;
/// What the bunker, the registry's checks, and the Ed25519 program add to the plan's compute
/// units. The plan measures its intent at the top level, and the bunker runs it by CPI.
const EXECUTE_UNITS: u32 = 250_000;
const HEAP_SIZE: u32 = 64 * 1024;

const fn spec(address: solana_address::Address) -> Address {
    Address(address.to_bytes())
}

/// The bunker's account, which holds its owner and nonce, and its vault, which holds the funds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BunkerAddresses {
    pub bunker: Address,
    pub vault: Address,
}

pub fn addresses(owner: &Address) -> Result<BunkerAddresses, String> {
    let program = solana_address::Address::new_from_array(BUNKER_PROGRAM.0);
    let find = |seed: &[u8]| {
        solana_address::Address::try_find_program_address(&[seed, &owner.0], &program)
            .map(|(address, _)| Address(address.to_bytes()))
            .ok_or_else(|| "the bunker has no program address".to_owned())
    };

    Ok(BunkerAddresses { bunker: find(b"bunker")?, vault: find(sdp_intents_render::BUNKER_VAULT_SEED)? })
}

/// The nonce that a bunker's account holds, or `None` when the bytes are not a bunker's.
pub fn nonce(account_data: &[u8]) -> Option<u64> {
    let bytes = account_data.get(NONCE_OFFSET..)?.first_chunk::<8>()?;

    (account_data.get(..8)? == discriminator("account:BunkerV1")).then(|| u64::from_le_bytes(*bytes))
}

/// The bunker's call for a plan: the text that the owner signs, and the instructions that run it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BunkerCall {
    pub text: String,
    /// `open` when the bunker has no account, then `execute`.
    pub instructions: Vec<Instruction>,
    pub expires_at: u64,
    pub compute_unit_limit: u32,
    pub loaded_accounts_data_size_limit: u32,
}

/// The state of the owner's bunker that the call depends on.
pub struct BunkerState<'a> {
    pub owner: &'a Address,
    /// The nonce, or `None` when the bunker has no account yet.
    pub nonce: Option<u64>,
    /// The cluster that the bunker program names, such as `mainnet`.
    pub cluster: &'a str,
    /// The slot that the text names, from [`RecentSlot::newest`].
    pub recent: RecentSlot,
}

impl BunkerCall {
    pub fn from_plan(plan: &Plan, state: &BunkerState<'_>) -> Result<Self, String> {
        let [intent] = plan.intents.as_slice() else { return Err("a bunker runs one intent".to_owned()) };
        let addresses = addresses(state.owner)?;
        let check = CheckCall::from_plan(plan, CheckInstruction::CheckIntentDigest, &intent.message_accounts)?;
        let text = format!(
            "{}{}",
            intent.text,
            sdp_intents_render::bunker_suffix(state.cluster, state.nonce.unwrap_or(0), check.expires_at, &state.recent)
        );

        let open = Instruction {
            program: BUNKER_PROGRAM,
            accounts: vec![
                meta(plan.transaction.fee_payer, AccountRole::WritableSigner),
                meta(addresses.bunker, AccountRole::Writable),
                meta(SYSTEM_PROGRAM, AccountRole::Readonly),
            ],
            data: [&discriminator("global:open")[..], &state.owner.0].concat(),
        };
        let fixed = [
            meta(addresses.bunker, AccountRole::Writable),
            meta(addresses.vault, AccountRole::Writable),
            meta(INSTRUCTIONS_SYSVAR, AccountRole::Readonly),
            meta(REGISTRY_PROGRAM, AccountRole::Readonly),
            meta(SLOT_HASHES_SYSVAR, AccountRole::Readonly),
        ];
        let execute = Instruction {
            program: BUNKER_PROGRAM,
            accounts: fixed.into_iter().chain(check.accounts).collect(),
            data: [&discriminator("global:execute")[..], &vec_bytes(&check.data)?, &state.recent.slot.to_le_bytes()]
                .concat(),
        };

        let budget = plan.transaction.budget;

        Ok(Self {
            text,
            instructions: match state.nonce {
                Some(_) => vec![execute],
                None => vec![open, execute],
            },
            expires_at: check.expires_at,
            compute_unit_limit: budget.compute_unit_limit.saturating_add(EXECUTE_UNITS),
            loaded_accounts_data_size_limit: budget.loaded_accounts_data_size_limit.saturating_mul(2),
        })
    }
}

/// The transaction that runs `call` once the owner signed its text: the Ed25519 instruction with the
/// signature, right before `execute`, paid by `fee_payer`.
pub fn signed_transaction(
    call: &BunkerCall,
    owner: &Address,
    signature: &[u8; 64],
    fee_payer: &Address,
) -> Result<Transaction, String> {
    let (execute, before) = match call.instructions.split_last() {
        Some((execute, before)) => (Some(execute), before),
        None => (None, &[][..]),
    };
    let signed = ed25519_instruction(owner, call.text.as_bytes(), signature)?;

    Ok(Transaction {
        fee_payer: *fee_payer,
        instructions: before.iter().cloned().chain([signed]).chain(execute.cloned()).collect(),
        budget: Budget {
            compute_unit_limit: call.compute_unit_limit,
            loaded_accounts_data_size_limit: call.loaded_accounts_data_size_limit,
            heap_size: HEAP_SIZE,
        },
        priority_fee_lamports: 0,
    })
}

/// allow-verbose: the Ed25519 program's wire format, which the bunker reads back.
/// One signature: the count and a padding byte, then seven `u16` offsets: the signature, its
/// instruction, the key, its instruction, the message, its length, and its instruction. An
/// instruction index of `u16::MAX` names this instruction. The key, the signature, and the text
/// follow the offsets.
fn ed25519_instruction(owner: &Address, text: &[u8], signature: &[u8; 64]) -> Result<Instruction, String> {
    const HEADER: u16 = 2 + 14;
    const THIS: u16 = u16::MAX;
    let key = HEADER;
    let signature_at = key.saturating_add(32);
    let text_at = signature_at.saturating_add(64);
    let text_len = u16::try_from(text.len()).map_err(|_| "the text is too long to sign".to_owned())?;
    let offsets = [signature_at, THIS, key, THIS, text_at, text_len, THIS];

    let data = [&[1u8, 0][..], &offsets.map(u16::to_le_bytes).concat(), &owner.0, signature, text].concat();

    Ok(Instruction { program: ED25519_PROGRAM, accounts: Vec::new(), data })
}

pub(crate) fn meta(address: Address, role: AccountRole) -> AccountMeta {
    AccountMeta { address, role }
}

pub(crate) fn vec_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let len = u32::try_from(bytes.len()).map_err(text)?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}

pub(crate) fn discriminator(name: &str) -> [u8; 8] {
    let digest: [u8; 32] = Sha256::digest(name.as_bytes()).into();
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}

fn text(cause: impl std::fmt::Display) -> String {
    cause.to_string()
}
