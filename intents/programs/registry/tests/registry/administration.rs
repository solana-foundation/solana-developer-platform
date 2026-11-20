//! The registry's own administration as intents, which the registry's builders build: approvals, the
//! head, removals, deprecations, authorities, the approval policy, and publishing. Each message names
//! its documents by id. The organization authority signs each change, and another key pays.
//!
//! The administered documents are `program.upgrade` with `bpf.program.upgrade` 1.0.0 approved, and
//! `bpf.program.upgrade` 1.1.0 published and not approved.

use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use registry::state::index::Index;
use registry::state::semver;
use sdp_intents_planner::Plan;
use sdp_intents_program_testing::{prepare, Documents};
use sdp_intents_spec::wire::{DocumentKind, SemverV1};

use crate::client::{self, IndexChange};
use crate::fixture::{write_buffer, Organization};
use crate::intents::{catalog, intent_text, read, report};
use crate::svm::{failure, funded, send, send_plan, svm, Failure, SOL};
use crate::upgrade::publish_program_documents;

pub(crate) const BPF_UPGRADE: &str = "bpf.program.upgrade";
/// 2026-11-14T20:00:00Z.
const END_OF_LIFE: u64 = 1_794_686_400;

/// Each administration interface with its implementation.
pub(crate) const OPERATIONS: [(&str, &str); 9] = [
    ("registry.approve", "sdp.registry.approve"),
    ("registry.unapprove", "sdp.registry.unapprove"),
    ("registry.setHead", "sdp.registry.setHead"),
    ("registry.remove", "sdp.registry.remove"),
    ("registry.deprecate", "sdp.registry.deprecate"),
    ("registry.undeprecate", "sdp.registry.undeprecate"),
    ("registry.setAuthority", "sdp.registry.setAuthority"),
    ("registry.setApprovalPolicy", "sdp.registry.setApprovalPolicy"),
    ("registry.publish", "sdp.registry.publish"),
];

/// `bpf.program.upgrade` at another version, or under another name.
pub(crate) fn bpf_upgrade_document(organization: &Organization, name: &str, version: &str) -> Result<Vec<u8>, Failure> {
    let json = read(&format!("implementations/{BPF_UPGRADE}"))?
        .replace(r#""id": "solana.org/bpf.program.upgrade""#, &format!(r#""id": "solana.org/{name}""#))
        .replace(r#""version": "1.0.0""#, &format!(r#""version": "{version}""#));
    let mut catalog = catalog(organization);
    catalog.compile_interface(&read("interfaces/program/upgrade")?).map_err(report)?;

    Ok(catalog.compile_implementation(&json).map_err(report)?.bytes.clone())
}

/// Publishes and approves each administration document.
pub(crate) fn publish_administration(svm: &mut LiteSVM, organization: &Organization) -> Result<(), Failure> {
    for (interface_name, implementation_name) in OPERATIONS {
        let mut catalog = catalog(organization);
        let interface = catalog.compile_interface(&read(&format!("interfaces/{interface_name}"))?).map_err(report)?;
        let interface = interface.bytes.clone();
        let implementation = catalog
            .compile_implementation(&read(&format!("implementations/{implementation_name}"))?)
            .map_err(report)?
            .bytes
            .clone();
        let interface_index = organization.create_interface(svm, interface_name)?;
        organization.publish(svm, interface_name, &interface, None)?;
        let implementation_index = organization.create_implementation(svm, implementation_name, &interface_index)?;
        organization.publish(svm, implementation_name, &implementation, Some(interface_index))?;
        let approval = organization.approval(&interface_index, &implementation_index);
        organization.approve(svm, &approval, &semver(1, 0, 0))?;
    }

    Ok(())
}

/// The intent of one administration operation, compiled with its documents.
pub(crate) fn administration_documents(
    organization: &Organization,
    operation: (&str, &str),
    inputs: &str,
    fee_payer: &Address,
) -> Result<Documents, Failure> {
    let (interface, implementation) = operation;
    let mut catalog = catalog(organization);
    catalog.compile_interface(&read(&format!("interfaces/{interface}"))?).map_err(report)?;
    catalog.compile_implementation(&read(&format!("implementations/{implementation}"))?).map_err(report)?;
    let intent = intent_text(interface, implementation, inputs);

    Ok(Documents::from_compiled(catalog.compile_intent(&intent).map_err(report)?, fee_payer))
}

struct Setup {
    svm: LiteSVM,
    organization: Organization,
    payer: Keypair,
    interface_index: Address,
    implementation_index: Address,
}

fn setup() -> Result<Setup, Failure> {
    let mut svm = svm()?;
    let organization = Organization::create(&mut svm, "solana.org")?;
    publish_program_documents(&mut svm, &organization)?;
    publish_administration(&mut svm, &organization)?;

    let interface_index = organization.index(DocumentKind::Interface, "program.upgrade");
    let implementation_index = organization.index(DocumentKind::Implementation, BPF_UPGRADE);
    let next = bpf_upgrade_document(&organization, BPF_UPGRADE, "1.1.0")?;
    organization.publish(&mut svm, BPF_UPGRADE, &next, Some(interface_index))?;
    let head = IndexChange {
        authority: organization.authority.pubkey(),
        organization: organization.address,
        index: implementation_index,
    };
    send(&mut svm, &[head.set_head(&semver(1, 0, 0))], &[&organization.authority])?;
    let payer = funded(&mut svm, 10 * SOL)?;

    Ok(Setup { svm, organization, payer, interface_index, implementation_index })
}

impl Setup {
    fn authority(&self) -> Address {
        self.organization.authority.pubkey()
    }

    /// The plan of `operation`, which the payer pays. The signer's verifier renders the same message.
    fn plan(&self, operation: (&str, &str), inputs: &str) -> Result<Plan, Failure> {
        let documents = administration_documents(&self.organization, operation, inputs, &self.payer.pubkey())?;
        let plan = prepare(&self.svm, &documents).map_err(|error| failure(error.to_string()))?;
        let verified = sdp_intents_program_testing::verify(&self.svm, &plan.transaction)
            .map_err(|error| failure(format!("{error:?}")))?;

        match verified.message == plan.message {
            true => Ok(plan),
            false => Err(failure(format!("the verifier read {}", verified.message))),
        }
    }

    fn send(&mut self, plan: &Plan) -> Result<(), Failure> {
        let authority = self.organization.authority.insecure_clone();

        send_plan(&mut self.svm, plan, &[&self.payer, &authority]).map(drop)
    }

    fn approval_inputs(&self, implementation: &str) -> String {
        format!(
            r#"{{ "authority": "{}", "interface": "solana.org/program.upgrade", "implementation": "{implementation}" }}"#,
            self.authority()
        )
    }

    fn document_inputs(&self, document: &str) -> String {
        format!(r#"{{ "authority": "{}", "document": "{document}" }}"#, self.authority())
    }

    fn index_data(&self, address: &Address) -> Vec<u8> {
        self.svm.get_account(address).map(|account| account.data).unwrap_or_default()
    }

    fn approvals(&self) -> Approvals {
        let implementation = self.index_data(&self.implementation_index);
        let interface = self.index_data(&self.interface_index);
        let approved = |index: Index<'_>| {
            index.versions.iter().filter(|entry| entry.approved.get()).map(|entry| entry.version).collect()
        };

        Approvals {
            entries: Index::parse(&implementation).map(approved).unwrap_or_default(),
            listed: Index::parse(&interface).is_ok_and(|index| index.approves(&self.implementation_index)),
        }
    }
}

/// The approved entries of `bpf.program.upgrade`, and whether the interface lists it. A version is approved
/// when both hold.
#[derive(Debug, PartialEq)]
struct Approvals {
    entries: Vec<SemverV1>,
    listed: bool,
}

fn approvals(entries: &[SemverV1], listed: bool) -> Approvals {
    Approvals { entries: entries.to_vec(), listed }
}

#[test]
fn the_approve_authority_approves_a_version_that_the_message_names() {
    let mut setup = setup().unwrap();
    let plan = setup.plan(OPERATIONS[0], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap();
    let expected = format!(
        "approve solana.org/bpf.program.upgrade@1.1.0 for solana.org/program.upgrade as {}; approved versions after: 1.0.0, \
         1.1.0; each later version needs its own approval",
        setup.authority()
    );
    assert!(plan.message.starts_with(&expected), "{}", plan.message);
    assert_eq!(sdp_intents_program_testing::built(&plan).len(), 1);

    setup.send(&plan).unwrap();
    assert_eq!(setup.approvals(), approvals(&[semver(1, 0, 0), semver(1, 1, 0)], true));
}

/// Taking the implementation off the list withdraws every approval. Putting it back approves its
/// approved entries again, so the message names 1.0.0 too.
#[test]
fn an_approval_names_each_version_that_it_approves_again() {
    let mut setup = setup().unwrap();
    let off = setup.plan(OPERATIONS[1], &setup.approval_inputs("solana.org/bpf.program.upgrade")).unwrap();
    assert!(off.message.contains("for solana.org/program.upgrade as "), "{}", off.message);
    assert!(off.message.contains("; approved versions after: none ||"), "{}", off.message);
    setup.send(&off).unwrap();
    assert_eq!(setup.approvals(), approvals(&[semver(1, 0, 0)], false));

    let back = setup.plan(OPERATIONS[0], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap();
    assert!(back.message.contains("approved versions after: 1.0.0, 1.1.0"), "{}", back.message);
    assert_eq!(sdp_intents_program_testing::built(&back).len(), 2);
    setup.send(&back).unwrap();
    assert_eq!(setup.approvals(), approvals(&[semver(1, 0, 0), semver(1, 1, 0)], true));
}

#[test]
fn the_approve_authority_unapproves_one_version() {
    let mut setup = setup().unwrap();
    let plan = setup.plan(OPERATIONS[1], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.0.0")).unwrap();
    assert!(plan.message.starts_with("unapprove solana.org/bpf.program.upgrade@1.0.0 for solana.org/program.upgrade"));
    assert!(plan.message.contains("; approved versions after: none ||"), "{}", plan.message);

    setup.send(&plan).unwrap();
    assert_eq!(setup.approvals(), approvals(&[], true));
}

/// After the implementation leaves the list, a version keeps its approved bit, which a later
/// approval would revive. The unapprove builder clears the bit anyway, so an approval of another
/// version approves that version alone (F10).
#[test]
fn the_approve_authority_clears_a_version_while_the_implementation_is_off_the_list() {
    let mut setup = setup().unwrap();
    let off = setup.plan(OPERATIONS[1], &setup.approval_inputs("solana.org/bpf.program.upgrade")).unwrap();
    setup.send(&off).unwrap();
    assert_eq!(setup.approvals(), approvals(&[semver(1, 0, 0)], false));

    let clear = setup.plan(OPERATIONS[1], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.0.0")).unwrap();
    setup.send(&clear).unwrap();
    assert_eq!(setup.approvals(), approvals(&[], false));

    let back = setup.plan(OPERATIONS[0], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap();
    setup.send(&back).unwrap();
    assert_eq!(setup.approvals(), approvals(&[semver(1, 1, 0)], true));
}

#[test]
fn the_update_authority_moves_the_head_then_removes_the_old_version() {
    let mut setup = setup().unwrap();
    let head = setup.plan(OPERATIONS[2], &setup.document_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap();
    let expected = format!(
        "make implementation solana.org/bpf.program.upgrade@1.1.0 the head as {}, in place of 1.0.0",
        setup.authority()
    );
    assert!(head.message.starts_with(&expected), "{}", head.message);
    setup.send(&head).unwrap();

    let refused =
        setup.plan(OPERATIONS[3], &setup.document_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap_err();
    assert!(refused.error.contains("removesHead"), "{refused}");

    let remove = setup.plan(OPERATIONS[3], &setup.document_inputs("solana.org/bpf.program.upgrade@1.0.0")).unwrap();
    let authority = setup.authority();
    let expected = format!(
        "remove implementation solana.org/bpf.program.upgrade@1.0.0 as {authority}: it no longer plans, it cannot be \
         published again, and its rent goes to {authority}"
    );
    assert!(remove.message.starts_with(&expected), "{}", remove.message);
    setup.send(&remove).unwrap();

    let organization = setup.organization.address;
    let old = client::version_address(DocumentKind::Implementation, &organization, BPF_UPGRADE, &semver(1, 0, 0));
    assert!(setup.svm.get_account(&old).is_none_or(|account| account.lamports == 0));
    let data = setup.index_data(&setup.implementation_index);
    let index = Index::parse(&data).unwrap();
    assert!(index.entry(&semver(1, 0, 0)).unwrap().removed.get());
    assert!(index.header.head == semver(1, 1, 0));
}

#[test]
fn the_update_authority_deprecates_a_document_and_clears_the_mark() {
    let mut setup = setup().unwrap();
    let inputs = format!(
        r#"{{ "authority": "{}", "document": "solana.org/program.setIdl", "replacement": "solana.org/program.upgrade",
            "endOfLife": "{END_OF_LIFE}" }}"#,
        setup.authority()
    );
    let plan = setup.plan(OPERATIONS[4], &inputs).unwrap();
    let expected = format!(
        "deprecate interface solana.org/program.setIdl as {}; replaced by solana.org/program.upgrade; end of life \
         2026-11-14T20:00:00Z",
        setup.authority()
    );
    assert!(plan.message.starts_with(&expected), "{}", plan.message);
    setup.send(&plan).unwrap();

    let set_idl = setup.organization.index(DocumentKind::Interface, "program.setIdl");
    let data = setup.index_data(&set_idl);
    let header = Index::parse(&data).unwrap().header;
    assert!(header.deprecated.get() && header.replaced_by == setup.interface_index);
    assert_eq!(header.end_of_life.get(), END_OF_LIFE);

    let clear = setup.plan(OPERATIONS[5], &setup.document_inputs("solana.org/program.setIdl")).unwrap();
    assert!(clear.message.starts_with("clear the deprecation of interface solana.org/program.setIdl as "));
    setup.send(&clear).unwrap();
    assert!(!Index::parse(&setup.index_data(&set_idl)).unwrap().header.deprecated.get());
}

#[test]
fn authorities_hand_their_roles_to_other_keys() {
    let mut setup = setup().unwrap();
    let authority = setup.authority();
    let next = Address::new_unique();
    let inputs = |document: &str, role: &str| {
        format!(
            r#"{{ "authority": "{authority}", "document": "{document}", "role": "{role}", "newAuthority": "{next}" }}"#
        )
    };

    let update = setup.plan(OPERATIONS[6], &inputs("solana.org/bpf.program.upgrade", "update")).unwrap();
    let expected = format!(
        "set the update authority of implementation solana.org/bpf.program.upgrade to {next} as {authority}, in place of the \
         organization authority, now {authority}"
    );
    assert!(update.message.starts_with(&expected), "{}", update.message);
    setup.send(&update).unwrap();
    assert!(Index::parse(&setup.index_data(&setup.implementation_index)).unwrap().header.update_authority == next);

    let refused = setup.plan(OPERATIONS[6], &inputs("solana.org/bpf.program.upgrade", "approve")).unwrap_err();
    assert!(refused.error.contains("wrongKind"), "{refused}");

    let approve = setup.plan(OPERATIONS[6], &inputs("solana.org/program.upgrade", "approve")).unwrap();
    assert!(approve.message.starts_with("set the approve authority of interface solana.org/program.upgrade to "));
    setup.send(&approve).unwrap();
    assert!(Index::parse(&setup.index_data(&setup.interface_index)).unwrap().header.approve_authority == next);

    let organization = setup.plan(OPERATIONS[6], &inputs("solana.org", "organization")).unwrap();
    let expected = format!(
        "set the organization authority of organization solana.org to {next} as {authority}, in place of {authority}"
    );
    assert!(organization.message.starts_with(&expected), "{}", organization.message);
    setup.send(&organization).unwrap();
    let data = setup.svm.get_account(&setup.organization.address).unwrap().data;
    assert_eq!(&data[8..40], next.as_ref());
}

#[test]
fn the_approve_authority_sets_the_approval_policy() {
    let mut setup = setup().unwrap();
    let inputs = format!(
        r#"{{ "authority": "{}", "interface": "solana.org/program.upgrade", "approveNewVersions": true }}"#,
        setup.authority()
    );
    let plan = setup.plan(OPERATIONS[7], &inputs).unwrap();
    assert!(
        plan.message.contains(
            "to: approve each later version of an approved implementation when it is published, unless it is a flow \
             or its tier is worse; in place of: approve each version by hand ||"
        ),
        "{}",
        plan.message
    );

    setup.send(&plan).unwrap();
    assert!(Index::parse(&setup.index_data(&setup.interface_index)).unwrap().header.approve_new_versions.get());
}

/// The payer writes the buffer, which needs no authority. The organization authority publishes it,
/// and reads the document's id and hash in the message.
#[test]
fn the_update_authority_publishes_a_buffer_that_the_message_names() {
    let mut setup = setup().unwrap();
    let document = bpf_upgrade_document(&setup.organization, BPF_UPGRADE, "1.2.0").unwrap();
    let payer = setup.payer.insecure_clone();
    let buffer = write_buffer(&mut setup.svm, &payer, &document).unwrap();
    let inputs = format!(r#"{{ "authority": "{}", "buffer": "{buffer}" }}"#, setup.authority());

    let plan = setup.plan(OPERATIONS[8], &inputs).unwrap();
    let hash: String = anchor_lang::sha256(&document).iter().map(|byte| format!("{byte:02x}")).collect();
    let expected = format!(
        "publish implementation solana.org/bpf.program.upgrade@1.2.0 from buffer {buffer} as {}; its SHA-256 is {hash}; it \
         implements solana.org/program.upgrade@^1.0.0; it is not approved until the interface's approve authority \
         approves it; the head stays 1.0.0",
        setup.authority()
    );
    assert!(plan.message.starts_with(&expected), "{}", plan.message);

    setup.send(&plan).unwrap();
    let data = setup.index_data(&setup.implementation_index);
    assert!(Index::parse(&data).unwrap().entry(&semver(1, 2, 0)).is_some());
    assert!(setup.svm.get_account(&buffer).is_none_or(|account| account.lamports == 0));
}

/// The writer changes the buffer after the plan. The builder reads other bytes under
/// `verify_intent`, so the publish fails and the version stays unpublished. The new version has
/// another version address. Its bump can differ from the stated bump, and the builder then refuses
/// before `verify_intent` compares the outputs.
#[test]
fn verify_intent_refuses_a_publish_after_the_buffer_changed() {
    const WRONG_BUMPS: u32 = 0x5d1b_0007;
    let mut setup = setup().unwrap();
    let document = bpf_upgrade_document(&setup.organization, BPF_UPGRADE, "1.2.0").unwrap();
    let payer = setup.payer.insecure_clone();
    let buffer = write_buffer(&mut setup.svm, &payer, &document).unwrap();
    let inputs = format!(r#"{{ "authority": "{}", "buffer": "{buffer}" }}"#, setup.authority());
    let plan = setup.plan(OPERATIONS[8], &inputs).unwrap();

    let other = bpf_upgrade_document(&setup.organization, BPF_UPGRADE, "1.3.0").unwrap();
    let document_len = u16::try_from(document.len()).unwrap();
    let rewrite = client::write_buffer(&payer.pubkey(), buffer_id(&document), document_len, 0, &other[..128]);
    send(&mut setup.svm, &[rewrite], &[&payer]).unwrap();

    let failed = setup.send(&plan).unwrap_err();
    assert!(failed.is(registry::RegistryError::WrongOutputs) || failed.custom_code() == Some(WRONG_BUMPS), "{failed}");
    let data = setup.index_data(&setup.implementation_index);
    assert!(Index::parse(&data).unwrap().entry(&semver(1, 2, 0)).is_none());
}

/// The buffer id that `fixture::write_buffer` picks for a document.
fn buffer_id(document: &[u8]) -> u32 {
    anchor_lang::sha256(document).first_chunk::<4>().map(|bytes| u32::from_le_bytes(*bytes)).unwrap_or_default()
}

/// The builder names the interface version below a new one, which `publish` checks it against,
/// and refuses a version that moves an input of it.
#[test]
fn the_publish_builder_checks_an_interface_version_against_the_one_below() {
    let mut setup = setup().unwrap();
    let interface = |version: &str, swapped: bool| {
        let mut text = read("interfaces/program/upgrade")
            .unwrap()
            .replace(r#""version": "1.0.0""#, &format!(r#""version": "{version}""#));
        if swapped {
            text = text
                .replacen(r#""name": "buffer""#, r#""name": "swap""#, 1)
                .replacen(r#""name": "spill""#, r#""name": "buffer""#, 1)
                .replacen(r#""name": "swap""#, r#""name": "spill""#, 1);
        }

        catalog(&setup.organization).compile_interface(&text).map_err(report).unwrap().bytes.clone()
    };
    let payer = setup.payer.insecure_clone();
    let plan_for = |setup: &mut Setup, document: &[u8]| {
        let buffer = write_buffer(&mut setup.svm, &payer, document).unwrap();
        let inputs = format!(r#"{{ "authority": "{}", "buffer": "{buffer}" }}"#, setup.authority());

        setup.plan(OPERATIONS[8], &inputs)
    };

    let (swapped, compatible) = (interface("1.1.0", true), interface("1.1.0", false));
    let refused = plan_for(&mut setup, &swapped).unwrap_err();
    assert!(refused.to_string().contains("incompatibleVersion"), "{refused}");

    let plan = plan_for(&mut setup, &compatible).unwrap();
    setup.send(&plan).unwrap();
    let data = setup.index_data(&setup.interface_index);
    assert!(Index::parse(&data).unwrap().entry(&semver(1, 1, 0)).is_some());
}

#[test]
fn publishing_a_new_implementation_creates_its_index() {
    let mut setup = setup().unwrap();
    let document = bpf_upgrade_document(&setup.organization, "bpf.program.upgradeNext", "1.0.0").unwrap();
    let authority = setup.organization.authority.insecure_clone();
    let buffer = write_buffer(&mut setup.svm, &authority, &document).unwrap();
    let inputs = format!(r#"{{ "authority": "{}", "buffer": "{buffer}" }}"#, setup.authority());

    let plan = setup.plan(OPERATIONS[8], &inputs).unwrap();
    assert!(plan.message.starts_with("publish implementation solana.org/bpf.program.upgradeNext@1.0.0 from buffer "));
    assert!(
        plan.message.contains(
            "; it creates the index, whose authorities are the organization authority; it is not approved until the \
             interface's approve authority approves it; no version is the head ||"
        ),
        "{}",
        plan.message
    );
    assert_eq!(sdp_intents_program_testing::built(&plan).len(), 2);

    setup.send(&plan).unwrap();
    let index = setup.organization.index(DocumentKind::Implementation, "bpf.program.upgradeNext");
    let data = setup.index_data(&index);
    let index = Index::parse(&data).unwrap();
    assert!(index.entry(&semver(1, 0, 0)).is_some() && index.header.interface == setup.interface_index);
}

#[test]
fn the_builder_refuses_a_signer_that_is_not_the_authority() {
    let setup = setup().unwrap();
    let inputs = format!(
        r#"{{ "authority": "{}", "interface": "solana.org/program.upgrade", "implementation": "solana.org/bpf.program.upgrade@1.1.0" }}"#,
        setup.payer.pubkey()
    );

    let refused = setup.plan(OPERATIONS[0], &inputs).unwrap_err();
    assert!(refused.error.contains("notTheAuthority"), "{refused}");
}

/// The authority approves 1.1.0 by hand after the plan. The builder refuses under `verify_intent`,
/// because the version is approved already.
#[test]
fn verify_intent_refuses_an_approval_after_the_state_changed() {
    let mut setup = setup().unwrap();
    let plan = setup.plan(OPERATIONS[0], &setup.approval_inputs("solana.org/bpf.program.upgrade@1.1.0")).unwrap();

    let approval = setup.organization.approval(&setup.interface_index, &setup.implementation_index);
    let authority = setup.organization.authority.insecure_clone();
    send(&mut setup.svm, &[approval.set_version_approval(true, &semver(1, 1, 0))], &[&authority]).unwrap();

    assert!(setup.send(&plan).is_err());
}
