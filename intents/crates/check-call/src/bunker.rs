//! A bunker (`programs/bunker`): a wallet that its owner controls by signing the text of an intent.
//! A plan of one intent, whose signer input is the bunker's vault, becomes the bunker's `execute`.
//! The owner signs [`BunkerCall::text`], and anyone sends [`signed_transaction`], which carries the
//! text and that signature in `execute`'s data and pays the fees.

mod wallet;

pub use wallet::{bunker_owner, wallet_lookup_address, wallet_lookup_owner, wallet_registration, WALLET_LOOKUP_SEED};

use sdp_intents_planner::{AccountMeta, Budget, Instruction, Plan, PlannedLabels, Transaction, REGISTRY_PROGRAM};

use crate::check_call::{CheckCall, CheckInstruction};
use crate::text;
pub use sdp_intents_bunker_text::RecentSlot;
pub use sdp_intents_bunker_text::RelayFee;
use sdp_intents_registry_client::{account_discriminator, borsh_bytes, instruction_discriminator, labels_address};
use sdp_intents_spec::{AccountRole, Address};

pub use sdp_intents_bunker_text::BUNKER_PROGRAM;
pub const SLOT_HASHES_SYSVAR: Address =
    spec(solana_address::Address::from_str_const("SysvarS1otHashes111111111111111111111111111"));
const SYSTEM_PROGRAM: Address = Address([0; 32]);

/// The nonce follows the discriminator and the owner in a bunker's account.
const NONCE_OFFSET: usize = 8 + 32;
/// What the bunker, its check of the owner's signature, and the registry's checks add to the plan's
/// compute units. The plan measures its intent at the top level, and the bunker runs it by CPI.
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

    Ok(BunkerAddresses {
        bunker: find(sdp_intents_bunker_text::BUNKER_SEED)?,
        vault: find(sdp_intents_bunker_text::BUNKER_VAULT_SEED)?,
    })
}

/// The nonce that a bunker's account holds, or `None` when the bytes are not a bunker's.
pub fn nonce(account_data: &[u8]) -> Option<u64> {
    let bytes = account_data.get(NONCE_OFFSET..)?.first_chunk::<8>()?;

    (account_data.get(..8)? == account_discriminator("BunkerV1")).then(|| u64::from_le_bytes(*bytes))
}

/// The bunker's call for a plan: the text that the owner signs, and the instructions that run it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BunkerCall {
    pub text: String,
    /// `open` when the bunker has no account, then `execute`, whose data lacks the signature and the
    /// text that [`signed_transaction`] appends.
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

/// Existing token accounts for a relay payment. The program checks their mint and authorities;
/// the source belongs to the vault and the destination belongs to the relay recipient.
pub struct RelayTokenAccounts {
    pub source: Address,
    pub destination: Address,
    pub token_program: Address,
}

impl BunkerCall {
    pub fn from_plan(plan: &Plan, state: &BunkerState<'_>) -> Result<Self, String> {
        Self::from_plan_with_fee(plan, state, None, None)
    }

    /// Adds a payment that the bunker executes atomically with the intent. A token fee needs
    /// existing token accounts; SOL needs none. Calls without a fee keep their original encoding.
    pub fn from_plan_with_fee(
        plan: &Plan,
        state: &BunkerState<'_>,
        fee: Option<&RelayFee>,
        tokens: Option<&RelayTokenAccounts>,
    ) -> Result<Self, String> {
        let [intent] = plan.intents.as_slice() else { return Err("a bunker runs one intent".to_owned()) };
        let addresses = addresses(state.owner)?;
        refuse_foreign_book(intent.labels.as_ref(), &addresses.vault)?;
        let check = CheckCall::from_plan(plan, CheckInstruction::CheckIntentDigest, &intent.message_accounts)?;

        if check.accounts.get(1).is_some_and(|payer| payer.address == addresses.vault) {
            let options =
                sdp_intents_spec::Intent::parse(&intent.intent).and_then(|intent| intent.options()).map_err(text)?;

            if !options.assertions {
                return Err("bunker-funded rent requires onchain guarantees".to_owned());
            }
        }

        let rent = check
            .accounts
            .get(1)
            .filter(|payer| payer.address == addresses.vault)
            .map(|_| {
                sdp_intents_bunker_text::bunker_rent_text(&sdp_intents_bunker_text::BunkerRent {
                    payer: addresses.vault,
                    max_lamports: check.rent_cap_lamports,
                })
            })
            .unwrap_or_default();

        let text = format!(
            "{}{}{}{}",
            intent.text,
            rent,
            fee.map(sdp_intents_bunker_text::relay_fee_text).unwrap_or_default(),
            sdp_intents_bunker_text::bunker_suffix(
                state.cluster,
                state.nonce.unwrap_or(0),
                check.expires_at,
                &state.recent
            )
        );

        let open = open_instruction(&plan.transaction.fee_payer, state.owner, &addresses.bunker);
        let expires_at = check.expires_at;
        let execute = execute_instruction(check, &addresses, &state.recent, fee, tokens)?;
        let budget = plan.transaction.budget;

        Ok(Self {
            text,
            instructions: match state.nonce {
                Some(_) => vec![execute],
                None => vec![open, execute],
            },
            expires_at,
            compute_unit_limit: budget.compute_unit_limit.saturating_add(EXECUTE_UNITS),
            loaded_accounts_data_size_limit: budget.loaded_accounts_data_size_limit.saturating_mul(2),
        })
    }
}

fn open_instruction(payer: &Address, owner: &Address, bunker: &Address) -> Instruction {
    Instruction {
        program: BUNKER_PROGRAM,
        accounts: vec![
            meta(*payer, AccountRole::WritableSigner),
            meta(*bunker, AccountRole::Writable),
            meta(SYSTEM_PROGRAM, AccountRole::Readonly),
        ],
        data: [&instruction_discriminator("open")[..], &owner.0].concat(),
    }
}

fn execute_instruction(
    check: CheckCall,
    addresses: &BunkerAddresses,
    recent: &RecentSlot,
    fee: Option<&RelayFee>,
    tokens: Option<&RelayTokenAccounts>,
) -> Result<Instruction, String> {
    let fixed = [
        meta(addresses.bunker, AccountRole::Writable),
        meta(addresses.vault, AccountRole::Writable),
        meta(REGISTRY_PROGRAM, AccountRole::Readonly),
        meta(SLOT_HASHES_SYSVAR, AccountRole::Readonly),
    ];
    let payment = fee.map(|fee| payment_accounts(fee, &addresses.vault, tokens)).transpose()?.unwrap_or_default();
    let prefix = match fee {
        None => instruction_discriminator("execute").to_vec(),
        Some(fee) => [
            &instruction_discriminator("execute_with_fee")[..],
            &fee.amount.get().to_le_bytes(),
            &fee.mint.0,
            &fee.recipient.0,
        ]
        .concat(),
    };

    Ok(Instruction {
        program: BUNKER_PROGRAM,
        accounts: fixed.into_iter().chain(payment).chain(check.accounts).collect(),
        data: [&prefix[..], &vec_bytes(&check.data)?, &recent.slot.to_le_bytes()].concat(),
    })
}

fn payment_accounts(
    fee: &RelayFee,
    vault: &Address,
    tokens: Option<&RelayTokenAccounts>,
) -> Result<Vec<AccountMeta>, String> {
    if fee.recipient == *vault {
        return Err("a relay fee pays another account".to_owned());
    }

    if fee.mint == SYSTEM_PROGRAM {
        return Ok(vec![meta(fee.recipient, AccountRole::Writable), meta(SYSTEM_PROGRAM, AccountRole::Readonly)]);
    }

    let tokens = tokens.ok_or("a token relay fee needs source and destination token accounts")?;

    Ok(vec![
        meta(fee.recipient, AccountRole::Writable),
        meta(fee.mint, AccountRole::Readonly),
        meta(tokens.source, AccountRole::Writable),
        meta(tokens.destination, AccountRole::Writable),
        meta(tokens.token_program, AccountRole::Readonly),
    ])
}

/// The transaction that runs `call` once the owner signed its text: `execute` with the text and the
/// signature as its last arguments, paid by `fee_payer`.
pub fn signed_transaction(call: &BunkerCall, signature: &[u8; 64], fee_payer: &Address) -> Result<Transaction, String> {
    let (execute, before) = call.instructions.split_last().ok_or("a bunker's call ends with `execute`")?;
    let data = [&execute.data[..], signature, &vec_bytes(call.text.as_bytes())?].concat();
    let execute = Instruction { data, ..execute.clone() };

    Ok(Transaction {
        fee_payer: *fee_payer,
        instructions: before.iter().cloned().chain([execute]).collect(),
        budget: Budget {
            compute_unit_limit: call.compute_unit_limit,
            loaded_accounts_data_size_limit: call.loaded_accounts_data_size_limit,
            heap_size: HEAP_SIZE,
        },
        priority_fee_lamports: 0,
    })
}

/// The bunker prints labels only from the vault's own book (`SignedTextPolicy::PdaBook` of
/// `sdp-intents-inner-intent`), so a plan that names another book fails here, before the owner
/// signs.
fn refuse_foreign_book(labels: Option<&PlannedLabels>, vault: &Address) -> Result<(), String> {
    let own = labels_address(vault, "").map_err(|error| error.to_string())?;

    match labels {
        Some(labels) if labels.book != own => {
            Err("a bunker's text prints labels only from the vault's own book".to_owned())
        }
        _ => Ok(()),
    }
}

pub(crate) fn meta(address: Address, role: AccountRole) -> AccountMeta {
    AccountMeta { address, role }
}

pub(crate) fn vec_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    borsh_bytes(bytes).ok_or_else(|| "a vector is longer than a borsh length holds".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_may_print_only_the_vaults_book() {
        let vault = Address([7; 32]);
        let labels = |book| PlannedLabels { book, hints: vec![0] };
        let own = labels_address(&vault, "").unwrap();
        let foreign = labels_address(&Address([8; 32]), "").unwrap();

        assert!(refuse_foreign_book(None, &vault).is_ok());
        assert!(refuse_foreign_book(Some(&labels(own)), &vault).is_ok());
        assert!(refuse_foreign_book(Some(&labels(foreign)), &vault).is_err());
    }
}
