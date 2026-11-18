//! The guards that a proposed transaction holds run whoever executes it. Here the proposer changes
//! the stored transfer to 2 SOL after the proposal, then approves and executes it through Squads with
//! no intent, and `check_guards` refuses it.

use anchor_v2_testing::Signer;
use registry::RegistryError;
use sdp_intents_planner::{AccountMeta, Instruction};
use sdp_intents_spec::AccountRole;
use sdp_intents_squads::{self as squads, INITIATE};

use super::*;
use crate::svm::send_plan;

/// `vault_transaction_execute`.
const EXECUTE_DISCRIMINATOR: [u8; 8] = [0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab];
/// A vault transaction's message follows its multisig, its creator, its index, three bumps, and an
/// empty list of ephemeral signers' bumps.
const MESSAGE_OFFSET: usize = 8 + 32 + 32 + 8 + 3 + 4;

/// The stored message's keys, each with the role that the message gives it, as execute takes them.
fn message_keys(data: &[u8]) -> Option<Vec<AccountMeta>> {
    let message = data.get(MESSAGE_OFFSET..)?;
    let ([signers, writable_signers, writable_non_signers], rest) = message.split_first_chunk::<3>()?;
    let (count, rest) = rest.split_first_chunk::<4>()?;
    let keys = rest.get(..usize::try_from(u32::from_le_bytes(*count)).ok()?.checked_mul(32)?)?;
    let role = |index: usize| {
        let signer_writable = index < usize::from(*writable_signers);
        let other_writable =
            index.checked_sub(usize::from(*signers)).is_some_and(|other| other < usize::from(*writable_non_signers));

        AccountRole::new(signer_writable || other_writable, false)
    };

    Some(
        keys.as_chunks::<32>()
            .0
            .iter()
            .enumerate()
            .map(|(index, key)| AccountMeta { address: sdp_intents_spec::Address(*key), role: role(index) })
            .collect(),
    )
}

#[test]
fn a_held_guard_refuses_a_transaction_that_breaks_its_intent() {
    let (mut setup, member) = keypair_setup(INITIATE).unwrap();
    let plan = propose_plan(&setup, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();

    let multisig = spec_address(&setup.multisig);
    let transaction = solana(&squads::transaction_address(&multisig, NEXT_INDEX).unwrap());
    let mut account = setup.svm.get_account(&transaction).unwrap();
    let amounts: Vec<usize> = account
        .data
        .windows(8)
        .enumerate()
        .filter(|(_, bytes)| *bytes == SOL.to_le_bytes())
        .map(|(at, _)| at)
        .collect();
    assert_eq!(amounts.len(), 3, "the intent in each guard call, and the transfer");
    account.data[amounts[1]..amounts[1] + 8].copy_from_slice(&(2 * SOL).to_le_bytes());
    let keys = message_keys(&account.data).unwrap();
    setup.svm.set_account(transaction, account).unwrap();

    let proposer = setup.proposer.insecure_clone();
    let proposer_address = spec_address(&proposer.pubkey());
    let approve = squads::approve(&multisig, NEXT_INDEX, &proposer_address).unwrap();
    send(&mut setup.svm, &proposer, &[approve], &[&proposer]).unwrap();

    let fixed = [
        AccountMeta { address: multisig, role: AccountRole::Readonly },
        AccountMeta { address: squads::proposal_address(&multisig, NEXT_INDEX).unwrap(), role: AccountRole::Writable },
        AccountMeta { address: spec_address(&transaction), role: AccountRole::Readonly },
        AccountMeta { address: proposer_address, role: AccountRole::ReadonlySigner },
    ];
    let execute = Instruction {
        program: squads::SQUADS_PROGRAM,
        accounts: fixed.into_iter().chain(keys).collect(),
        data: EXECUTE_DISCRIMINATOR.to_vec(),
    };
    let failed = send(&mut setup.svm, &proposer, &[execute], &[&proposer]).unwrap_err();

    assert!(
        failed.error.contains(&format!("Custom({})", 6000 + RegistryError::PostconditionFailed as u32)),
        "{failed}"
    );
    assert_eq!(lamports(&setup, &setup.to), 0);
}
