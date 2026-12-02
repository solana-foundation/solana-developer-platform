//! A bunker's text prints the labels of the vault's own book, and only those (`DESIGN.md`, 4.5).

use anchor_lang::Address;
use anchor_v2_testing::{Keypair, Signer};
use registry::RegistryError;
use sdp_intents_planner::{IntentDocuments, Plan, PlanRequest};
use sdp_intents_registry_client as registry_client;
use sdp_intents_spec::labels::{KindV1, LabelV1, LabelsHeaderV1, LABELS_DISCRIMINATOR};
use sdp_intents_spec::wire::PodU32;
use sdp_intents_squads::VOTE;

use super::*;
use crate::intents::spec_address;

/// Writes the book of `owner` with `labels`. A vault is a PDA and cannot sign `add_labels`, so the
/// test writes the account that the registry would.
fn write_book(
    setup: &mut Setup,
    owner: &Address,
    labels: &[(Address, &str)],
) -> Result<sdp_intents_spec::Address, Failure> {
    let book = registry_client::labels_address(&spec_address(owner), "").map_err(|error| failure(error.to_string()))?;
    let count = u32::try_from(labels.len()).map_err(|error| failure(error.to_string()))?;
    let header = LabelsHeaderV1 {
        authority: spec_address(owner),
        owner: spec_address(owner),
        kind_count: 1,
        count: PodU32::new(count),
        ..LabelsHeaderV1::default()
    };
    let kind = KindV1::new("wallet").map_err(|error| failure(error.to_string()))?;
    let entries = labels
        .iter()
        .map(|(address, label)| {
            LabelV1::new(spec_address(address), 0, label).map_err(|error| failure(error.to_string()))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let data = [
        &LABELS_DISCRIMINATOR[..],
        bytemuck::bytes_of(&header),
        bytemuck::bytes_of(&kind),
        bytemuck::cast_slice(&entries),
    ]
    .concat();
    let account = solana_account::Account {
        lamports: setup.svm.minimum_balance_for_rent_exemption(data.len()),
        data,
        owner: registry::ID,
        executable: false,
        rent_epoch: 0,
    };
    setup.svm.set_account(solana(&book), account).map_err(|error| failure(format!("{error:?}")))?;

    Ok(book)
}

/// The approve vote of the bunker's vault, planned with `book` as the signer's book.
fn labeled_vote(setup: &Setup, relayer: &Keypair, book: sdp_intents_spec::Address) -> Result<Plan, Failure> {
    let documents = vote_documents(setup, Vote::Approve, TRANSACTION_INDEX, &relayer.pubkey())?;
    let witness = witness_documents(setup, Transfer::Static, SOL)?;
    let witnesses = [witness.as_witness(spec_address(&setup.vault))];
    let request = PlanRequest {
        intents: vec![IntentDocuments { witnesses: &witnesses, ..documents.as_intent() }],
        labels: Some(book),
        ..documents.request()
    };

    sdp_intents_program_testing::prepare_request(&setup.svm, &request, Vec::new())
        .map_err(|error| failure(format!("{error:?}")))
}

/// The owner reads the whole vote in the vault's labels, the stored transaction included: the
/// multisig, its vault under the owner's own name in place of the derived one, and the recipient.
#[test]
fn a_bunker_vote_prints_the_vaults_labels_in_the_stored_transaction() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let voter = setup.voter;
    let labels = [(setup.multisig, "Ops multisig"), (setup.vault, "treasury"), (setup.to, "Bob")];
    let book = write_book(&mut setup, &voter, &labels).unwrap();

    let plan = labeled_vote(&setup, &relayer, book).unwrap();
    assert_eq!(plan.intents[0].labels.as_ref().map(|labels| labels.hints.clone()), Some(vec![0, 1, 2]));

    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let read = format!(
        "approve Squads transaction 1 of Ops multisig as {}: transfer 1 SOL from treasury to Bob; {NOT_CHECKED}\n\n",
        setup.voter
    );
    assert!(call.text.contains(&read), "{}", call.text);

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, TRANSACTION_INDEX), Some(APPROVED));
}

/// A planner that names another book could print a label that its owner chose. The planner refuses
/// it, and the bunker refuses it onchain when a planner names it anyway.
#[test]
fn a_bunker_refuses_labels_from_another_book() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let multisig = setup.multisig;
    let voter = setup.voter;
    let foreign = write_book(&mut setup, &Address::new_unique(), &[(multisig, "Ops multisig")]).unwrap();

    let refused = labeled_vote(&setup, &relayer, foreign).unwrap_err();
    assert!(refused.error.contains("NotTheSignersBook"), "{}", refused.error);

    let own = write_book(&mut setup, &voter, &[(multisig, "Ops multisig")]).unwrap();
    let plan = labeled_vote(&setup, &relayer, own).unwrap();
    let mut call = bunker_call(&mut setup, &plan, &owner).unwrap();
    assert!(swap_book(&mut call, &own, &foreign) > 0, "the call names no book");

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(bunker::InnerError::WrongBook), "{failed}");
}

/// Names `to` in place of the book `from` in each instruction of `call`, as a planner that skips
/// the offchain check would.
fn swap_book(call: &mut BunkerCall, from: &sdp_intents_spec::Address, to: &sdp_intents_spec::Address) -> usize {
    call.instructions
        .iter_mut()
        .map(|instruction| {
            let changed = instruction
                .accounts
                .iter_mut()
                .filter(|meta| meta.address == *from)
                .map(|meta| {
                    meta.address = *to;

                    1
                })
                .sum::<usize>();

            changed.saturating_add(replace_all(&mut instruction.data, &from.0, &to.0))
        })
        .sum()
}

/// A label that changes after the owner signs renders other text, so the bunker refuses it.
#[test]
fn a_label_that_changes_after_signing_fails_closed() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, VOTE).unwrap();
    let multisig = setup.multisig;
    let voter = setup.voter;
    write_book(&mut setup, &voter, &[(multisig, "Ops multisig")]).unwrap();

    let book = registry_client::labels_address(&spec_address(&voter), "").unwrap();
    let plan = labeled_vote(&setup, &relayer, book).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    write_book(&mut setup, &voter, &[(multisig, "Our multisig")]).unwrap();

    let failed = send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap_err();
    assert!(failed.is(RegistryError::WrongAuthorization), "{failed}");
}
