//! `squads.v4.execute` of a vault transaction that loads keys from two lookup tables, against the
//! mainnet Squads v4 program. Squads checks every key of the execution at its account index, so it
//! is the oracle for the order in which the builder names the loaded keys.

mod common;

use anchor_v2_testing::Signer;
use sdp_intents_spec::Address;
use sdp_intents_squads::{self as squads, VaultTransaction};

use common::{send, set_account, solana, spec, squad, staged_build, SOL};

const ADDRESS_LOOKUP_TABLE_PROGRAM: Address =
    Address(solana_address::Address::from_str_const("AddressLookupTab1e1111111111111111111111111").to_bytes());
/// `build_execute_v1` of the squads builder.
const BUILD_EXECUTE: [u8; 8] = [0xe2, 0xf6, 0xff, 0xd4, 0x61, 0x7a, 0x13, 0xa7];
const TRANSACTION_INDEX: u64 = 1;

/// An active table that holds `addresses`: its state, deactivation slot, last extended slot and
/// start index, no authority, and two bytes of padding come first.
fn table_data(addresses: &[Address]) -> Vec<u8> {
    let header = [&1u32.to_le_bytes()[..], &u64::MAX.to_le_bytes(), &[0; 8 + 1 + 33 + 2]].concat();

    [header, addresses.iter().flat_map(|address| address.0).collect()].concat()
}

/// The vault's transfer of 1 SOL to `to`, which names `listed` after the two accounts of the
/// transfer. The first table loads `listed` readonly, and the second loads `to` writable, so `to`
/// takes account index 2 and `listed` index 3.
fn message(vault: &Address, tables: [&Address; 2]) -> Vec<u8> {
    let transfer = [&2u32.to_le_bytes()[..], &SOL.to_le_bytes()].concat();
    let data_len = u16::try_from(transfer.len()).unwrap_or(u16::MAX).to_le_bytes();
    let [first, second] = tables;

    [
        &[1u8, 1, 0, 2][..],
        &vault.0,
        &[0; 32],
        &[1, 1, 3, 0, 2, 3],
        &data_len,
        &transfer,
        &[2],
        &first.0,
        &[0, 1, 0],
        &second.0,
        &[1, 0, 0],
    ]
    .concat()
}

#[test]
fn a_member_executes_a_transaction_whose_first_table_loads_only_a_readonly_key() {
    let mut squad = squad(1).unwrap();
    let member = squad.members.remove(0);
    let [to, listed, first_table, second_table] = [(); 4].map(|()| spec(&anchor_v2_testing::Keypair::new().pubkey()));
    set_account(&mut squad.svm, &solana(&first_table), &ADDRESS_LOOKUP_TABLE_PROGRAM, table_data(&[listed])).unwrap();
    set_account(&mut squad.svm, &solana(&second_table), &ADDRESS_LOOKUP_TABLE_PROGRAM, table_data(&[to])).unwrap();

    let proposer = spec(&member.pubkey());
    let stored = VaultTransaction {
        multisig: &squad.multisig,
        index: TRANSACTION_INDEX,
        proposer: &proposer,
        instructions: &[],
    };
    let create = stored.create_encoded(&message(&squad.vault, [&first_table, &second_table]), 0).unwrap();
    send(&mut squad.svm, &member, &create, &[&member]).unwrap();
    let approve = squads::approve(&squad.multisig, TRANSACTION_INDEX, &proposer).unwrap();
    send(&mut squad.svm, &member, &[approve], &[&member]).unwrap();

    let data = [&BUILD_EXECUTE[..], &TRANSACTION_INDEX.to_le_bytes(), &0u32.to_le_bytes()].concat();
    let accounts = [
        squad.multisig,
        proposer,
        squads::transaction_address(&squad.multisig, TRANSACTION_INDEX).unwrap(),
        squads::proposal_address(&squad.multisig, TRANSACTION_INDEX).unwrap(),
    ];
    let execute = staged_build(&mut squad.svm, &data, &accounts, &proposer).unwrap();

    send(&mut squad.svm, &member, &execute, &[&member]).unwrap();
    assert_eq!(squad.svm.get_balance(&solana(&to)), Some(SOL));
}
