//! A stored transaction that loads the recipient from an address lookup table. The builder reads the
//! table in a `MoreAccounts` round, and a member approves and executes it through intents.

use anchor_v2_testing::Signer;
use sdp_intents_squads::{EXECUTE, VOTE};

use super::*;
use crate::svm::send_plan;

const ADDRESS_LOOKUP_TABLE_PROGRAM: &str = "AddressLookupTab1e1111111111111111111111111";
/// The table's state, deactivation slot, last extended slot and its start index, an authority of
/// none, and two bytes of padding.
const TABLE_HEADER: usize = 4 + 8 + 8 + 1 + 33 + 2;

/// A table that holds `to`.
fn set_table(setup: &mut Setup, table: &Address) -> Result<(), Failure> {
    let data = [&1u32.to_le_bytes()[..], &u64::MAX.to_le_bytes(), &[0; 8 + 1 + 33 + 2], setup.to.as_ref()].concat();
    assert_eq!(data.len(), TABLE_HEADER + 32);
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
