//! The planner's verifier as a WebAssembly module, which `@sdp/intents-verifier` loads. A signer
//! runs it in its own process against its own RPC, so the service that planned a transaction does
//! not also verify it.
//!
//! The module does no IO. Each [`step`] takes a message and every account that the caller fetched
//! so far. It returns the accounts to fetch next, or what the message proves. The lookup tables
//! come first, because the message decodes only with them.
//!
//! allow-verbose: the input layout is a wire format that `@sdp/intents-verifier` builds bytes from.
//! The input is little-endian:
//!
//! ```text
//! u32 message_len, message
//! u32 account_count, then for each account:
//!   u8 address_len, address as base58
//!   u8 exists, and when it is 1:
//!     u8 owner_len, owner as base58, u64 lamports, u32 data_len, data
//! then, when the caller knows any, u32 intent_count, then for each intent:
//!   u32 intent_len, the whole intent document
//! ```
//!
//! A private intent goes onchain with its private inputs blanked, so its message renders from the
//! known intent that blanks to it.
//!
//! The output is JSON: `{ "fetch": [address] }`, `{ "verified": { message, intents, unverified } }`,
//! or `{ "error": { code, message } }`.

mod bunker;
mod input;
mod landed;

use std::sync::{Mutex, PoisonError};

use serde_json::{json, Value};

use sdp_intents_message::{LookupTable, WireMessage};
use sdp_intents_planner::json::{base58, verified_json};
use sdp_intents_planner::{verify_transaction_labeled, AccountMap, VerifiedTransaction, VerifyStep};
use sdp_intents_spec::Address;

pub use input::{Input, InputError};

/// The input that JavaScript writes and the output that it reads. Both live in the module's memory,
/// so JavaScript reads them through a pointer.
static INPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static OUTPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

/// Resizes the input to `len` bytes and returns where it starts. The pointer is valid until the
/// next call.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn input(len: usize) -> *mut u8 {
    let mut input = INPUT.lock().unwrap_or_else(PoisonError::into_inner);
    input.clear();
    input.resize(len, 0);

    input.as_mut_ptr()
}

/// Runs [`step`] on the input, and returns the length of the JSON that [`output`] points at.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn verify() -> usize {
    let answer = step_json(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    let mut output = OUTPUT.lock().unwrap_or_else(PoisonError::into_inner);
    *output = answer.into_bytes();

    output.len()
}

/// Reads what a landed transaction reports for each intent, and returns the length of its JSON. The input of
/// this call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn landed() -> usize {
    let answer = landed::landed_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    let mut output = OUTPUT.lock().unwrap_or_else(PoisonError::into_inner);
    *output = answer.into_bytes();

    output.len()
}

/// Derives a bunker's addresses from its owner, and returns the length of its JSON. The input of
/// this call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn bunker() -> usize {
    let answer = bunker::bunker_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    let mut output = OUTPUT.lock().unwrap_or_else(PoisonError::into_inner);
    *output = answer.into_bytes();

    output.len()
}

/// The bytes that a bunker's owner signs, and returns the length of their JSON. The input of this
/// call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn owner_messages() -> usize {
    let answer = bunker::owner_messages_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    let mut output = OUTPUT.lock().unwrap_or_else(PoisonError::into_inner);
    *output = answer.into_bytes();

    output.len()
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.lock().unwrap_or_else(PoisonError::into_inner).as_ptr()
}

/// What the verifier needs next, or what it found.
#[derive(Debug)]
pub enum Step {
    Fetch(Vec<Address>),
    Verified(Box<VerifiedTransaction>),
}

#[derive(Debug)]
pub enum StepError {
    Input(InputError),
    Message(sdp_intents_message::MessageError),
    Verify(sdp_intents_planner::VerifyError),
}

impl StepError {
    fn code(&self) -> &'static str {
        match self {
            Self::Input(_) => "badInput",
            Self::Message(_) => "badMessage",
            Self::Verify(_) => "doesNotVerify",
        }
    }
}

impl core::fmt::Display for StepError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Input(error) => write!(f, "{error}"),
            Self::Message(error) => write!(f, "{error}"),
            Self::Verify(error) => write!(f, "the transaction does not verify: {error}"),
        }
    }
}

pub fn step(input: &Input) -> Result<Step, StepError> {
    let message = WireMessage::parse(&input.message).map_err(StepError::Message)?;
    let table_addresses = message.lookup_tables();
    let missing_tables: Vec<Address> =
        table_addresses.iter().filter(|address| input.account(address).is_none()).copied().collect();

    if !missing_tables.is_empty() {
        return Ok(Step::Fetch(missing_tables));
    }

    let tables = table_addresses
        .iter()
        .map(|address| LookupTable::read(*address, input.account(address).flatten()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(StepError::Message)?;
    let transaction = message.decode(&tables).map_err(StepError::Message)?;

    let mut accounts = AccountMap::default();
    let (addresses, fetched): (Vec<Address>, Vec<_>) = input.accounts.iter().cloned().unzip();
    accounts.insert_fetched(&addresses, fetched);

    let known: Vec<&[u8]> = input.intents.iter().map(Vec::as_slice).collect();

    match verify_transaction_labeled(&transaction, &accounts, &known, input.book.as_ref()).map_err(StepError::Verify)? {
        VerifyStep::Fetch(addresses) => Ok(Step::Fetch(addresses)),
        VerifyStep::Done(verified) => Ok(Step::Verified(verified)),
    }
}

fn step_json(bytes: &[u8]) -> Value {
    let answer = Input::parse(bytes).map_err(StepError::Input).and_then(|input| step(&input));

    match answer {
        Ok(Step::Fetch(addresses)) => json!({ "fetch": addresses.iter().map(base58).collect::<Vec<_>>() }),
        Ok(Step::Verified(verified)) => json!({ "verified": verified_json(&verified) }),
        Err(error) => json!({ "error": { "code": error.code(), "message": error.to_string() } }),
    }
}

#[cfg(test)]
mod tests {
    use sdp_intents_message::MessageVersion;
    use sdp_intents_planner::{Account, Budget, Instruction, Transaction};
    use solana_hash::Hash;

    use super::*;

    const FEE_PAYER: Address = Address([1; 32]);
    const TABLE: Address = Address([5; 32]);

    fn transaction() -> Transaction {
        Transaction {
            fee_payer: FEE_PAYER,
            instructions: vec![Instruction { program: Address([9; 32]), accounts: Vec::new(), data: vec![1] }],
            budget: Budget { compute_unit_limit: 20_000, loaded_accounts_data_size_limit: 9_000, heap_size: 64 * 1024 },
            priority_fee_lamports: 0,
        }
    }

    /// The bytes that `@sdp/intents-verifier` writes for `message` and `accounts`.
    fn encoded(message: &[u8], accounts: &[(Address, Option<Account>)]) -> Vec<u8> {
        let address = |address: &Address| {
            let text = base58(address);

            [&[u8::try_from(text.len()).unwrap()][..], text.as_bytes()].concat()
        };
        let account = |(key, account): &(Address, Option<Account>)| match account {
            None => [address(key), vec![0]].concat(),
            Some(account) => [
                address(key),
                vec![1],
                address(&account.owner),
                account.lamports.to_le_bytes().to_vec(),
                u32::try_from(account.data.len()).unwrap().to_le_bytes().to_vec(),
                account.data.clone(),
            ]
            .concat(),
        };

        [
            u32::try_from(message.len()).unwrap().to_le_bytes().to_vec(),
            message.to_vec(),
            u32::try_from(accounts.len()).unwrap().to_le_bytes().to_vec(),
            accounts.iter().flat_map(account).collect(),
        ]
        .concat()
    }

    #[test]
    fn reads_the_input_that_the_library_writes() {
        let accounts = vec![
            (Address([2; 32]), None),
            (Address([3; 32]), Some(Account { owner: TABLE, lamports: 7, data: vec![4] })),
        ];
        let bytes = encoded(&[8, 9], &accounts);

        assert_eq!(
            Input::parse(&bytes),
            Ok(Input { message: vec![8, 9], accounts: accounts.clone(), intents: vec![], book: None })
        );
        assert_eq!(Input::parse(&[&bytes[..], &[0]].concat()), Err(InputError::Truncated("intent count")));

        let with_intent = [&bytes[..], &1u32.to_le_bytes(), &2u32.to_le_bytes(), &[5, 6]].concat();
        let intents = vec![vec![5, 6]];
        let read = Input { message: vec![8, 9], accounts, intents, book: None };
        assert_eq!(Input::parse(&with_intent).as_ref(), Ok(&read));
        assert_eq!(Input::parse(&[&with_intent[..], &[0]].concat()), Err(InputError::NotAnAddress(String::new())));

        let book = base58(&Address([4; 32]));
        let book_len = u8::try_from(book.len()).unwrap();
        let with_book = [&with_intent[..], &[book_len], book.as_bytes()].concat();
        assert_eq!(Input::parse(&with_book), Ok(Input { book: Some(Address([4; 32])), ..read }));
        assert_eq!(Input::parse(&[&with_book[..], &[0]].concat()), Err(InputError::TrailingBytes));
        assert!(matches!(Input::parse(&bytes[..bytes.len() - 1]), Err(InputError::Truncated(_))));
    }

    /// A v0 message decodes only with its lookup tables, so they are the first fetch.
    #[test]
    fn fetches_the_lookup_tables_first() {
        let table = LookupTable { address: TABLE, addresses: vec![Address([3; 32])] };
        let mut with_table = transaction();
        with_table.instructions[0].accounts = vec![sdp_intents_planner::AccountMeta {
            address: Address([3; 32]),
            role: sdp_intents_spec::AccountRole::Readonly,
        }];
        let message = WireMessage::compile(&with_table, Hash::default(), MessageVersion::V0, &[table]).unwrap();

        let answer = step_json(&encoded(message.bytes(), &[]));

        assert_eq!(answer, json!({ "fetch": [base58(&TABLE)] }));
    }

    /// A transaction with no `verify_intent` proves only its payers, and lists its instruction.
    #[test]
    fn lists_each_instruction_that_no_segment_holds() {
        let message = WireMessage::compile(&transaction(), Hash::default(), MessageVersion::V1, &[]).unwrap();

        let answer = step_json(&encoded(message.bytes(), &[]));

        assert_eq!(answer["verified"]["intents"], json!([]));
        assert_eq!(answer["verified"]["unverified"], json!([0]));
    }

    #[test]
    fn answers_an_error_as_json() {
        assert_eq!(step_json(&[1, 0, 0, 0])["error"]["code"], "badInput");
        assert_eq!(step_json(&encoded(&[0xff], &[]))["error"]["code"], "badMessage");
    }
}
