//! A proposal of a stated flow: `solana.org/bpf-upgrade-and-idl` upgrades a program whose upgrade
//! authority is the multisig's vault, and sets its IDL, in one stored transaction. The proposal's
//! message names the flow and each step's hash. A vote and the execution take the flow as their
//! witness, with each step as a part of the stored transaction.
//!

use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_planner::{Plan, Witness};
use sdp_intents_program_testing::Documents;
use sdp_intents_squads::{EXECUTE, INITIATE, VOTE};

use super::*;
use crate::svm::send_plan;
use crate::upgrade::{compiled, publish_program_documents, Release};

/// The release flow's intent, and its steps' intents, with the vault as the authority.
struct ReleaseIntents {
    flow: Documents,
    steps: Vec<Vec<u8>>,
    release: Release,
}

fn release_setup(setup: &mut Setup) -> Result<ReleaseIntents, Failure> {
    publish_program_documents(&mut setup.svm, &setup.organization)?;
    let release = Release::place(&mut setup.svm, &setup.vault)?;
    // The loader refuses to upgrade a program in the slot that deployed it.
    setup.svm.warp_to_slot(100);
    let vault = setup.vault;
    let intent = |interface: &str, implementation: &str, inputs: &str| {
        format!(
            r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/{interface}@^1",
                "implementation": "solana.org/{implementation}@^1", "inputs": {inputs} }}"#
        )
    };
    let catalog = compiled(&setup.organization)?;
    let flow = catalog
        .compile_intent(&intent("program.release", "bpf-upgrade-and-idl", &release.release_inputs(&vault)))
        .map_err(report)?;
    let upgrade = format!(
        r#"{{ "authority": "{vault}", "program": "{}", "buffer": "{}", "spill": "{vault}" }}"#,
        release.program, release.buffer
    );
    let set_idl = format!(
        r#"{{ "authority": "{vault}", "program": "{}", "buffer": "{}" }}"#,
        release.program, release.idl_buffer
    );
    let steps = [("program.upgrade", "bpf-upgrade", upgrade), ("program.setIdl", "program-metadata-idl", set_idl)]
        .iter()
        .map(|(interface, implementation, inputs)| {
            catalog
                .compile_intent(&intent(interface, implementation, inputs))
                .map(|compiled| compiled.bytes)
                .map_err(report)
        })
        .collect::<Result<_, _>>()?;

    Ok(ReleaseIntents {
        flow: Documents {
            interface: flow.interface.bytes.clone(),
            implementation: flow.implementation.bytes.clone(),
            intent: flow.bytes,
            fee_payer: spec_address(&vault),
        },
        steps,
        release,
    })
}

/// The proposal of the release at the next index by `setup.voter`.
fn propose_release(setup: &Setup, intents: &ReleaseIntents, fee_payer: &Address) -> Result<Plan, Failure> {
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/multisig.propose@^1",
  "implementation": "solana.org/squads-v4-propose@^1",
  "inputs": {{
    "member": "{}",
    "multisig": "{}",
    "transactionIndex": "{NEXT_INDEX}",
    "transaction": {{
      "interface": "solana.org/program.release@^1",
      "implementation": "solana.org/bpf-upgrade-and-idl@^1",
      "inputs": {}
    }}
  }}
}}"#,
        setup.voter,
        setup.multisig,
        intents.release.release_inputs(&setup.vault),
    );
    let mut catalog = compiled(&setup.organization)?;
    catalog.compile_interface(definitions::MULTISIG_PROPOSE).map_err(report)?;
    catalog.compile_implementation(definitions::SQUADS_V4_PROPOSE).map_err(report)?;
    let compiled = catalog.compile_intent(&intent).map_err(report)?;
    let documents = Documents {
        interface: compiled.interface.bytes.clone(),
        implementation: compiled.implementation.bytes.clone(),
        intent: compiled.bytes,
        fee_payer: spec_address(fee_payer),
    };

    prepare_for_voter(setup, &documents, &[], &intents.steps)
}

fn vote_on_release(setup: &Setup, intents: &ReleaseIntents, vote: Vote, fee_payer: &Address) -> Result<Plan, Failure> {
    let documents = vote_documents(setup, vote, NEXT_INDEX, fee_payer)?;
    let witness = Witness {
        interface: &intents.flow.interface,
        implementation: &intents.flow.implementation,
        intent: &intents.flow.intent,
        rent_payer: spec_address(&setup.vault),
        steps: &intents.steps,
    };

    prepare_for_voter(setup, &documents, &[witness], &[])
}

/// The flow's outcome, then each step's with its hash, and the vault by its label.
fn release_text(intents: &ReleaseIntents) -> [String; 3] {
    let release = &intents.release;

    [
        format!("release: 1: {}", release.upgrade_text()),
        format!("; the verify record of {VAULT_LABEL} names "),
        format!(", then 2: {}", release.idl_text()),
    ]
}

#[test]
fn a_member_proposes_approves_and_executes_a_release() {
    let (mut setup, member) = keypair_setup(INITIATE | VOTE | EXECUTE).unwrap();
    let intents = release_setup(&mut setup).unwrap();

    let plan = propose_release(&setup, &intents, &member.pubkey()).unwrap();
    let proposed = format!("propose Squads transaction 2 of {} as {}: ", setup.multisig, setup.voter);
    assert!(plan.message.contains(&proposed), "{}", plan.message);
    release_text(&intents).iter().for_each(|text| assert!(plan.message.contains(text), "{}", plan.message));
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();

    let approve = vote_on_release(&setup, &intents, Vote::Approve, &member.pubkey()).unwrap();
    release_text(&intents).iter().for_each(|text| assert!(approve.message.contains(text), "{}", approve.message));
    send_plan(&mut setup.svm, &approve, &[&member]).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(APPROVED));

    let execute = vote_on_release(&setup, &intents, Vote::Execute, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();
    assert!(intents.release.landed(&setup.svm));
}

/// The bunker's owner reads the flow and both hashes in the text that they sign. Under the bunker,
/// the registry calls the Squads builder and the release's two builders.
#[test]
fn a_bunker_proposes_a_release_that_its_owner_read() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, INITIATE).unwrap();
    let intents = release_setup(&mut setup).unwrap();

    let plan = propose_release(&setup, &intents, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    release_text(&intents).iter().for_each(|text| assert!(call.text.contains(text), "{}", call.text));

    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(ACTIVE));
}

/// The bunker's owner reads the release in the approval and in the execution too. The witness holds
/// each step as its versions, so a vote with the verify record's text fits a v1 transaction.
#[test]
fn a_bunker_approves_and_executes_a_release_that_its_owner_read() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, INITIATE | VOTE | EXECUTE).unwrap();
    let intents = release_setup(&mut setup).unwrap();

    let plan = propose_release(&setup, &intents, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();

    for vote in [Vote::Approve, Vote::Execute] {
        let plan = vote_on_release(&setup, &intents, vote, &relayer.pubkey()).unwrap();
        let call = bunker_call(&mut setup, &plan, &owner).unwrap();
        release_text(&intents).iter().for_each(|text| assert!(call.text.contains(text), "{}", call.text));

        let relayer_address = spec_address(&relayer.pubkey());
        let signed =
            bunker_call::signed_transaction(&call, &spec_address(&owner.pubkey()), &[0; 64], &relayer_address).unwrap();
        let size = sdp_intents_program_testing::v1_size(&signed).unwrap();
        assert!(size <= BUNKER_PROPOSAL_BUDGET, "{size}");

        send_signed(&mut setup, &owner, &relayer, &call, &call.text.clone()).unwrap();
    }

    assert!(intents.release.landed(&setup.svm));
}

/// Each send refuses a transaction over the 4,096 bytes of a v1 transaction. These budgets keep a
/// margin under that limit. The bunker's proposal adds the text that its owner signs, the bunker's
/// accounts, and the bunker's `open`.
const PLAIN_PROPOSAL_BUDGET: usize = 3_000;
const BUNKER_PROPOSAL_BUDGET: usize = 4_000;

#[test]
fn a_release_proposal_fits_a_v1_transaction_with_a_margin() {
    let owner = Keypair::new();
    let (mut setup, relayer) = bunker_setup(&owner, INITIATE).unwrap();
    let intents = release_setup(&mut setup).unwrap();
    let relayer_address = spec_address(&relayer.pubkey());

    let plan = propose_release(&setup, &intents, &relayer.pubkey()).unwrap();
    let call = bunker_call(&mut setup, &plan, &owner).unwrap();
    let signed =
        bunker_call::signed_transaction(&call, &spec_address(&owner.pubkey()), &[0; 64], &relayer_address).unwrap();
    let bunker_size = sdp_intents_program_testing::v1_size(&signed).unwrap();
    assert!(bunker_size <= BUNKER_PROPOSAL_BUDGET, "{bunker_size}");

    setup.bunker_owner = None;
    let plain = propose_release(&setup, &intents, &relayer.pubkey()).unwrap();
    let plain_size = sdp_intents_program_testing::v1_size(&plain.transaction).unwrap();
    assert!(plain_size <= PLAIN_PROPOSAL_BUDGET, "{plain_size}");
}
