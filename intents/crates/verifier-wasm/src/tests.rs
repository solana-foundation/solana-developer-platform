use serde_json::json;

use sdp_intents_message::{LookupTable, WireMessage};
use sdp_intents_planner::json::base58;
use sdp_intents_spec::Address;

use crate::verification::step_json;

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
    let accounts =
        vec![(Address([2; 32]), None), (Address([3; 32]), Some(Account { owner: TABLE, lamports: 7, data: vec![4] }))];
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
