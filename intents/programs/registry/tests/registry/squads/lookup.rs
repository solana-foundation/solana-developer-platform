//! Stored transactions that load keys from address lookup tables. A vote's builder reads each table in
//! a `MoreAccounts` round, and a member approves and executes the transaction through intents. A
//! proposal can store a checked message that loads keys from the proposer's tables.

use anchor_v2_testing::Signer;
use sdp_intents_squads::{ALL_PERMISSIONS, EXECUTE, VOTE};

use super::checked::{stored_intent, Compact};
use super::*;
use crate::svm::send_plan;

const ADDRESS_LOOKUP_TABLE_PROGRAM: &str = "AddressLookupTab1e1111111111111111111111111";
/// The table's state, deactivation slot, last extended slot and its start index, an authority of
/// none, and two bytes of padding.
pub(super) const TABLE_HEADER: usize = 4 + 8 + 8 + 1 + 33 + 2;

/// A table that holds `to`.
fn set_table(setup: &mut Setup, table: &Address) -> Result<(), Failure> {
    let to = setup.to;
    set_table_of(setup, table, &[to])
}

/// An active table that holds `addresses`.
pub(super) fn set_table_of(setup: &mut Setup, table: &Address, addresses: &[Address]) -> Result<(), Failure> {
    let header = [&1u32.to_le_bytes()[..], &u64::MAX.to_le_bytes(), &[0; 8 + 1 + 33 + 2]].concat();
    let data = [header, addresses.iter().flat_map(|address| address.to_bytes()).collect()].concat();
    let account = solana_account::Account {
        lamports: setup.svm.minimum_balance_for_rent_exemption(data.len()),
        data,
        owner: ADDRESS_LOOKUP_TABLE_PROGRAM.parse().map_err(|_| failure("bad address".into()))?,
        executable: false,
        rent_epoch: 0,
    };

    setup.svm.set_account(*table, account).map_err(|error| failure(format!("{error:?}")))
}

/// The vault's transfer of 1 SOL, with the recipient loaded from `table`: the vault and the System
/// program are static, and the recipient is the first writable key that the table loads.
fn message_with_table(setup: &Setup, table: &Address) -> Vec<u8> {
    let transfer = [&2u32.to_le_bytes()[..], &SOL.to_le_bytes()].concat();
    let data_len = u16::try_from(transfer.len()).unwrap_or(u16::MAX).to_le_bytes();

    [
        &[1u8, 1, 0, 2][..],
        setup.vault.as_ref(),
        &[0; 32],
        &[1, 1, 2, 0, 2],
        &data_len,
        &transfer,
        &[1],
        table.as_ref(),
        &[1, 0, 0],
    ]
    .concat()
}

#[test]
fn a_member_approves_and_executes_a_transaction_that_loads_keys_from_a_table() {
    let (mut setup, member) = keypair_setup(VOTE | EXECUTE).unwrap();
    let table = Address::new_unique();
    set_table(&mut setup, &table).unwrap();

    let multisig = spec_address(&setup.multisig);
    let proposer = spec_address(&setup.proposer.pubkey());
    let stored = VaultTransaction { multisig: &multisig, index: NEXT_INDEX, proposer: &proposer, instructions: &[] };
    let proposer_keypair = setup.proposer.insecure_clone();
    let create = stored.create_encoded(&message_with_table(&setup, &table), 0).unwrap();
    send(&mut setup.svm, &proposer_keypair, &create, &[&proposer_keypair]).unwrap();

    let approve = vote_plan(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &approve, &[&member]).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(APPROVED));

    let execute = vote_plan(&setup, Vote::Execute, NEXT_INDEX, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();
    assert_eq!(lamports(&setup.svm, &setup.to), SOL);
}

/// The table holds every key of the plain proposal's stored message that is no signer and no
/// program, so the proposal with the table stores a smaller message. Each check names the table and
/// reads the stored message through it when Squads runs it.
#[test]
fn a_proposal_stores_checks_and_instructions_that_load_keys_from_a_table() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let plain = propose_plan(&setup, &member.pubkey()).unwrap();
    let stored = Compact::of_plan(&plain).unwrap();
    let programs = [solana(&sdp_intents_spec::Address(squads_builder::ID.to_bytes())), Address::default()];
    let loadable: Vec<Address> = stored
        .keys()
        .iter()
        .filter(|key| !key.role.signer())
        .map(|key| solana(&key.address))
        .filter(|address| !programs.contains(address))
        .collect();
    let table = Address::new_unique();
    set_table_of(&mut setup, &table, &loadable).unwrap();

    let options = ProposalOptions { lookup_tables: vec![table], ..ProposalOptions::default() };
    let plan = propose_transfer(&setup, &member.pubkey(), Transfer::Static, &options).unwrap();
    let [plain_len, table_len] = [&plain, &plan].map(|plan| Compact::stored_bytes(plan).unwrap().len());
    // A loaded key takes an index byte in place of its 32 bytes. The lookup and the table's own key
    // take 67 bytes.
    assert_eq!(plain_len - table_len, 31 * loadable.len() - 67, "{table_len} of {plain_len}");
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();

    let witness = witness_documents(&setup, Transfer::Static, SOL).unwrap();
    assert_eq!(stored_intent(&setup, NEXT_INDEX).unwrap(), witness.intent);

    let approve = vote_plan(&setup, Vote::Approve, NEXT_INDEX, &member.pubkey()).unwrap();
    assert!(approve.message.contains(CHECKED), "{}", approve.message);
    send_plan(&mut setup.svm, &approve, &[&member]).unwrap();

    let execute = vote_plan(&setup, Vote::Execute, NEXT_INDEX, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();
    assert_eq!(lamports(&setup.svm, &setup.to), SOL);
}

#[test]
fn a_proposal_refuses_a_table_that_loads_no_key() {
    let (mut setup, member) = keypair_setup(ALL_PERMISSIONS).unwrap();
    let table = Address::new_unique();
    set_table_of(&mut setup, &table, &[Address::new_unique()]).unwrap();

    let options = ProposalOptions { lookup_tables: vec![table], ..ProposalOptions::default() };
    let refused = propose_transfer(&setup, &member.pubkey(), Transfer::Static, &options).unwrap_err();
    assert!(refused.to_string().contains("unusedTable"), "{refused}");
}
