use super::*;
use crate::budget::BudgetRequests;
use crate::lookup::{LOOKUP_TABLE_HEADER_LEN, LOOKUP_TABLE_PROGRAM, LOOKUP_TABLE_TAG};
use sdp_intents_planner::{Account, AccountMeta, Budget, Instruction, Transaction};
use sdp_intents_spec::{AccountRole, Address};
use solana_hash::Hash;
const FEE_PAYER: Address = Address([1; 32]);
const PROGRAM: Address = Address([9; 32]);

fn meta(byte: u8, role: AccountRole) -> AccountMeta {
    AccountMeta { address: Address([byte; 32]), role }
}

fn transaction(priority_fee_lamports: u64) -> Transaction {
    Transaction {
        fee_payer: FEE_PAYER,
        instructions: vec![Instruction {
            program: PROGRAM,
            accounts: vec![
                meta(1, AccountRole::WritableSigner),
                meta(2, AccountRole::ReadonlySigner),
                meta(3, AccountRole::Writable),
                meta(4, AccountRole::Readonly),
            ],
            data: vec![7, 8],
        }],
        budget: Budget { compute_unit_limit: 20_000, loaded_accounts_data_size_limit: 9_000, heap_size: 64 * 1024 },
        priority_fee_lamports,
    }
}

fn table() -> LookupTable {
    LookupTable { address: Address([5; 32]), addresses: vec![Address([3; 32]), Address([4; 32])] }
}

fn table_account(table: &LookupTable) -> Account {
    let addresses: Vec<u8> = table.addresses.iter().flat_map(|address| address.0).collect();
    let header = [&LOOKUP_TABLE_TAG[..], &[0xff; 8], &[0; LOOKUP_TABLE_HEADER_LEN - 12]].concat();

    Account { owner: LOOKUP_TABLE_PROGRAM, lamports: 1, data: [header, addresses].concat() }
}

/// Each version decodes to the transaction that compiled it. A legacy or v0 message holds its
/// budget as ComputeBudget instructions before the transaction's own.
#[test]
fn each_version_decodes_to_the_transaction_that_compiled_it() {
    let original = transaction(5_000);

    for version in [MessageVersion::Legacy, MessageVersion::V0, MessageVersion::V1] {
        let message = WireMessage::compile(&original, Hash::default(), version, &[]).unwrap();
        let parsed = WireMessage::parse(message.bytes()).unwrap();
        let decoded = parsed.decode(&[]).unwrap();
        let own: Vec<&Instruction> =
            decoded.instructions.iter().filter(|instruction| !instruction.is_budget()).collect();

        assert_eq!(parsed.version(), version);
        assert_eq!(decoded.fee_payer, FEE_PAYER);
        assert_eq!(own, original.instructions.iter().collect::<Vec<_>>());
        assert_eq!(decoded.budget, original.budget);
        assert_eq!(decoded.priority_fee_lamports, 5_000);
    }

    let round_trip: Vec<Instruction> =
        original.instructions.iter().map(|instruction| planner_instruction(&solana_instruction(instruction))).collect();
    assert_eq!(round_trip, original.instructions);
}

/// A v0 message reads the accounts of its table after its static keys, and none of them signs.
#[test]
fn a_v0_message_reads_its_lookup_table() {
    let table = table();
    let message =
        WireMessage::compile(&transaction(0), Hash::default(), MessageVersion::V0, core::slice::from_ref(&table))
            .unwrap();
    let read = LookupTable::read(table.address, Some(&table_account(&table))).unwrap();

    assert_eq!(message.lookup_tables(), [table.address]);
    assert_eq!(read, table);
    let decoded = message.decode(&[read]).unwrap();
    let own: Vec<Instruction> =
        decoded.instructions.into_iter().filter(|instruction| !instruction.is_budget()).collect();

    assert_eq!(own, transaction(0).instructions);
    assert!(message.decode(&[]).is_err());
}

/// Solana compiles the writable key of the second table before the readonly key of the first,
/// and the decode reads them back in that order.
#[test]
fn a_v0_message_reads_writable_keys_of_every_table_before_readonly_keys() {
    let first = LookupTable { address: Address([5; 32]), addresses: vec![Address([4; 32])] };
    let second = LookupTable { address: Address([6; 32]), addresses: vec![Address([3; 32])] };
    let tables = [first.clone(), second.clone()];
    let message = WireMessage::compile(&transaction(0), Hash::default(), MessageVersion::V0, &tables).unwrap();
    let read = [
        LookupTable::read(first.address, Some(&table_account(&first))).unwrap(),
        LookupTable::read(second.address, Some(&table_account(&second))).unwrap(),
    ];

    let decoded = message.decode(&read).unwrap();
    let own: Vec<Instruction> =
        decoded.instructions.into_iter().filter(|instruction| !instruction.is_budget()).collect();

    assert_eq!(message.lookup_tables().len(), 2);
    assert_eq!(own, transaction(0).instructions);
}

#[test]
fn a_lookup_table_has_its_program_and_tag() {
    let table = table();
    let other_owner = Account { owner: PROGRAM, ..table_account(&table) };
    let uninitialized = Account { data: vec![0; LOOKUP_TABLE_HEADER_LEN], ..table_account(&table) };

    assert!(LookupTable::read(table.address, None).is_err());
    assert!(LookupTable::read(table.address, Some(&other_owner)).is_err());
    assert!(LookupTable::read(table.address, Some(&uninitialized)).is_err());
}

/// The runtime charges the price for each unit of the limit, rounded up to a lamport. A price
/// with no limit leaves the fee to the runtime's default.
#[test]
fn a_compute_unit_price_gives_the_priority_fee() {
    let price = |micro_lamports: u64| [&[3][..], &micro_lamports.to_le_bytes()].concat();
    let limit = [&[2][..], &30_000u32.to_le_bytes()].concat();
    let fee = |requests: &[&[u8]]| {
        requests.iter().try_fold(BudgetRequests::default(), |requests, data| requests.with(data))?.budget()
    };

    assert_eq!(fee(&[&limit, &price(1_000_001)]).unwrap().priority_fee_lamports, 30_001);
    assert_eq!(fee(&[&limit]).unwrap().priority_fee_lamports, 0);
    assert!(fee(&[&price(1)]).is_err());
    assert!(fee(&[&limit, &limit]).is_err());
    assert!(fee(&[&[9]]).is_err());
}

/// A legacy message sets the price that rounds down, so its fee is at most the transaction's.
#[test]
fn a_legacy_priority_fee_rounds_down() {
    let original =
        Transaction { budget: Budget { compute_unit_limit: 30_000, ..transaction(0).budget }, ..transaction(10_001) };
    let message = WireMessage::compile(&original, Hash::default(), MessageVersion::Legacy, &[]).unwrap();

    assert_eq!(message.decode(&[]).unwrap().priority_fee_lamports, 10_001);
}

#[test]
fn a_message_with_bytes_past_its_end_does_not_parse() {
    let message = WireMessage::compile(&transaction(0), Hash::default(), MessageVersion::Legacy, &[]).unwrap();

    assert!(WireMessage::parse(&[message.bytes(), &[0]].concat()).is_err());
}

#[test]
fn a_legacy_transaction_fits_one_packet() {
    let large = Transaction {
        instructions: vec![Instruction { program: PROGRAM, accounts: Vec::new(), data: vec![0; 1_200] }],
        ..transaction(0)
    };

    let compile = |version| WireMessage::compile(&large, Hash::default(), version, &[]).unwrap();

    assert!(compile(MessageVersion::Legacy).check_size().is_err());
    assert!(compile(MessageVersion::V1).check_size().is_ok());
}
