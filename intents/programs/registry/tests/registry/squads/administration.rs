//! Governance of the registry through a multisig. The vault is the approve authority of
//! `program.upgrade`, and a member proposes `solana.org/registry-approve` as a stated intent, so the
//! proposal's message names the implementation version and the interface. A vote and the execution
//! take the approval as their witness, and the execution approves the version.

use anchor_v2_testing::Signer;
use registry::state::index::Index;
use registry::state::semver;
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_squads::{EXECUTE, INITIATE, VOTE};

use super::*;
use crate::administration::{
    administration_documents, bpf_upgrade_document, publish_administration, read, BPF_UPGRADE, OPERATIONS,
};
use crate::client::IndexChange;
use crate::svm::send_plan;
use crate::upgrade::publish_program_documents;

/// Publishes `program.upgrade` with `bpf-upgrade` 1.0.0 approved and 1.1.0 not, and the
/// administration documents. The organization authority makes the vault the interface's approve
/// authority.
fn registry_setup(setup: &mut Setup) -> Result<(), Failure> {
    publish_program_documents(&mut setup.svm, &setup.organization)?;
    publish_administration(&mut setup.svm, &setup.organization)?;

    let interface_index = setup.organization.index(DocumentKind::Interface, "program.upgrade");
    let next = bpf_upgrade_document(&setup.organization, BPF_UPGRADE, "1.1.0")?;
    setup.organization.publish(&mut setup.svm, BPF_UPGRADE, &next, Some(interface_index))?;

    let change = IndexChange {
        authority: setup.organization.authority.pubkey(),
        organization: setup.organization.address,
        index: interface_index,
    };
    let authority = setup.organization.authority.insecure_clone();

    crate::svm::send(&mut setup.svm, &[change.set_approve_authority(&setup.vault)], &[&authority]).map(drop)
}

fn approval_inputs(setup: &Setup) -> String {
    format!(
        r#"{{ "authority": "{}", "interface": "solana.org/program.upgrade", "implementation": "solana.org/bpf-upgrade@1.1.0" }}"#,
        setup.vault
    )
}

/// The proposal of the approval at the next index by `setup.voter`.
fn propose_approval(setup: &Setup, fee_payer: &Address) -> Result<Plan, Failure> {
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
      "interface": "solana.org/registry.approve@^1",
      "implementation": "solana.org/registry-approve@^1",
      "inputs": {}
    }}
  }}
}}"#,
        setup.voter,
        setup.multisig,
        approval_inputs(setup),
    );
    let mut catalog = catalog(&setup.organization);
    catalog.compile_interface(&read("interfaces/registry.approve")?).map_err(report)?;
    catalog.compile_implementation(&read("implementations/registry-approve")?).map_err(report)?;
    catalog.compile_interface(definitions::MULTISIG_PROPOSE).map_err(report)?;
    catalog.compile_implementation(definitions::SQUADS_V4_PROPOSE).map_err(report)?;
    let compiled = catalog.compile_intent(&intent).map_err(report)?;
    let documents = Documents {
        interface: compiled.interface.bytes.clone(),
        implementation: compiled.implementation.bytes.clone(),
        intent: compiled.bytes,
        fee_payer: spec_address(fee_payer),
    };

    sdp_intents_program_testing::prepare(&setup.svm, &documents).map_err(|error| failure(error.to_string()))
}

fn vote_on_approval(setup: &Setup, vote: Vote, fee_payer: &Address) -> Result<Plan, Failure> {
    let documents = vote_documents(setup, vote, NEXT_INDEX, fee_payer)?;
    let witness = administration_documents(&setup.organization, OPERATIONS[0], &approval_inputs(setup), &setup.vault)?;

    prepare_witnessed(&setup.svm, &documents, &[witness.as_witness(spec_address(&setup.vault))])
        .map_err(|error| failure(error.to_string()))
}

fn approves_next_version(setup: &Setup) -> bool {
    let index = setup.organization.index(DocumentKind::Implementation, BPF_UPGRADE);
    let data = setup.svm.get_account(&index).map(|account| account.data).unwrap_or_default();

    Index::parse(&data).is_ok_and(|index| index.entry(&semver(1, 1, 0)).is_some_and(|entry| entry.approved.get()))
}

#[test]
fn a_member_proposes_approves_and_executes_a_registry_approval() {
    let (mut setup, member) = keypair_setup(INITIATE | VOTE | EXECUTE).unwrap();
    registry_setup(&mut setup).unwrap();
    let approval = format!(
        "approve solana.org/bpf-upgrade@1.1.0 for solana.org/program.upgrade as {}; approved versions after: 1.0.0, \
         1.1.0",
        setup.vault
    );

    let plan = propose_approval(&setup, &member.pubkey()).unwrap();
    let proposed = format!("propose Squads transaction 2 of {} as {}: {approval}", setup.multisig, setup.voter);
    assert!(plan.message.contains(&proposed), "{}", plan.message);
    send_plan(&mut setup.svm, &plan, &[&member]).unwrap();

    let approve = vote_on_approval(&setup, Vote::Approve, &member.pubkey()).unwrap();
    assert!(approve.message.contains(&approval), "{}", approve.message);
    send_plan(&mut setup.svm, &approve, &[&member]).unwrap();
    assert_eq!(proposal_status(&setup, NEXT_INDEX), Some(APPROVED));
    assert!(!approves_next_version(&setup));

    let execute = vote_on_approval(&setup, Vote::Execute, &member.pubkey()).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();
    assert!(approves_next_version(&setup));
}
