//! The registry client builds each instruction with the bytes and the accounts that Anchor builds,
//! and its views read the accounts that the registry writes.

use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::Address;
use anchor_v2_testing::Signer;
use sdp_intents_program_testing::definitions;
use sdp_intents_registry_client as registry_client;
use sdp_intents_registry_client::{ConfigView, IndexView, OrganizationView, RegistryInstruction};
use sdp_intents_spec::wire::{DocumentKind, PodU16, SemverV1};

use crate::client;
use crate::intents::{publish_transfer, spec_address};
use crate::svm::{registry_admin, svm};

fn assert_same(ours: RegistryInstruction, anchor: Instruction) {
    let accounts: Vec<_> = ours
        .accounts
        .iter()
        .map(|meta| (Address::new_from_array(meta.address.0), meta.role.signer(), meta.role.writable()))
        .collect();
    let expected: Vec<_> = anchor.accounts.iter().map(|meta| (meta.pubkey, meta.is_signer, meta.is_writable)).collect();

    assert_eq!(ours.data, anchor.data);
    assert_eq!(accounts, expected);
}

#[test]
fn builds_the_instructions_that_anchor_builds() {
    let payer = Address::new_unique();
    let authority = Address::new_unique();
    let creator = Address::new_unique();
    let organization = client::organization_address("solana.org");
    let name_hash = client::name_hash("token.transfer");
    let interface_index = client::index_address(DocumentKind::Interface, &organization, "token.transfer");
    let implementation_index = client::index_address(DocumentKind::Implementation, &organization, "splToken.transfer");
    let version = SemverV1 { major: PodU16::new(1), minor: PodU16::new(2), patch: PodU16::new(3) };

    assert_eq!(registry_client::organization_address("solana.org").unwrap(), spec_address(&organization));
    assert_eq!(registry_client::config_address().unwrap(), spec_address(&client::config_address()));
    assert_eq!(registry_client::program_data_address().unwrap(), spec_address(&client::program_data_address()));
    assert_same(
        registry_client::initialize_config(&spec_address(&payer), &spec_address(&authority), &spec_address(&creator))
            .unwrap(),
        client::initialize_config(&payer, &authority, &creator),
    );
    assert_same(
        registry_client::set_registry_admin(&spec_address(&authority), &spec_address(&creator)).unwrap(),
        client::set_registry_admin(&authority, &creator),
    );
    assert_same(
        registry_client::set_organizations_gated(&spec_address(&authority), false).unwrap(),
        client::set_organizations_gated(&authority, false),
    );
    assert_same(
        registry_client::create_organization(
            &spec_address(&payer),
            &spec_address(&creator),
            "solana.org",
            &spec_address(&authority),
        )
        .unwrap(),
        client::create_organization(&payer, &creator, "solana.org", &authority),
    );
    let new_interface = registry_client::NewInterface {
        payer: &spec_address(&payer),
        authority: &spec_address(&authority),
        organization: &spec_address(&organization),
        index: &spec_address(&interface_index),
    };
    assert_same(
        registry_client::create_interface(&new_interface, &name_hash, registry_client::IndexAuthorities::default()),
        client::create_interface(&payer, &authority, &organization, "token.transfer"),
    );

    let new = registry_client::NewImplementation {
        payer: &spec_address(&payer),
        authority: &spec_address(&authority),
        organization: &spec_address(&organization),
        interface_index: &spec_address(&interface_index),
        index: &spec_address(&implementation_index),
    };
    assert_same(
        registry_client::create_implementation(&new, &client::name_hash("splToken.transfer"), &Default::default()),
        client::create_implementation(&payer, &authority, &organization, &interface_index, "splToken.transfer"),
    );

    let buffer = client::buffer_address(&payer, 7);
    assert_eq!(registry_client::buffer_address(&spec_address(&payer), 7).unwrap(), spec_address(&buffer));
    assert_same(
        registry_client::write_buffer(&spec_address(&payer), &spec_address(&buffer), 7, 900, 800, &[5; 100]).unwrap(),
        client::write_buffer(&payer, 7, 900, 800, &[5; 100]),
    );

    let version_account =
        client::version_address(DocumentKind::Implementation, &organization, "splToken.transfer", &version);
    assert_eq!(
        registry_client::version_address(
            DocumentKind::Implementation,
            &spec_address(&organization),
            &client::name_hash("splToken.transfer"),
            &version
        )
        .unwrap(),
        spec_address(&version_account)
    );

    for interface in [None, Some(interface_index)] {
        let ours = registry_client::Publication {
            payer: spec_address(&payer),
            authority: spec_address(&authority),
            organization: spec_address(&organization),
            index: spec_address(&implementation_index),
            buffer: spec_address(&buffer),
            buffer_writer: spec_address(&payer),
            version: spec_address(&version_account),
            interface_index: interface.as_ref().map(spec_address),
            lower_version: interface.as_ref().map(spec_address),
            higher_version: None,
        };
        let anchor = client::Publication {
            payer,
            authority,
            organization,
            index: implementation_index,
            buffer,
            buffer_writer: payer,
            version: version_account,
            interface_index: interface,
            lower_version: interface,
            higher_version: None,
        };
        assert_same(ours.instruction(&[9; 32]), client::publish(&anchor, [9; 32]));
    }

    let ours = registry_client::Approval {
        authority: spec_address(&authority),
        organization: spec_address(&organization),
        interface_index: spec_address(&interface_index),
        implementation_index: spec_address(&implementation_index),
    };
    let anchor = client::Approval { authority, organization, interface_index, implementation_index };
    assert_same(ours.approve_implementation(&spec_address(&payer)), anchor.approve_implementation(&payer));
    assert_same(ours.approve_version(&version), anchor.set_version_approval(true, &version));

    let change = registry_client::IndexChange {
        authority: spec_address(&authority),
        organization: spec_address(&organization),
        index: spec_address(&interface_index),
    };
    let anchor_change = client::IndexChange { authority, organization, index: interface_index };
    assert_same(change.set_approval_policy(true), anchor_change.set_approval_policy(true));
    assert_same(change.set_update_authority(&spec_address(&payer)), anchor_change.set_update_authority(&payer));
    assert_same(change.set_approve_authority(&spec_address(&payer)), anchor_change.set_approve_authority(&payer));
    assert_same(change.set_head(&version), anchor_change.set_head(&version));
    let deprecation = registry_client::Deprecation {
        replaced_by: Some(spec_address(&implementation_index)),
        end_of_life: Some(1_800_000_000),
    };
    assert_same(
        change.set_deprecation(Some(&deprecation)),
        anchor_change.set_deprecation(true, Some(implementation_index), 1_800_000_000),
    );
    assert_same(change.set_deprecation(None), anchor_change.set_deprecation(false, None, 0));
    assert_same(
        registry_client::set_organization_authority(
            &spec_address(&organization),
            &spec_address(&authority),
            &spec_address(&payer),
        ),
        client::set_organization_authority(&organization, &authority, &payer),
    );
}

#[test]
fn reads_the_accounts_that_the_registry_writes() {
    let mut svm = svm().unwrap();
    let published = publish_transfer(&mut svm, definitions::SYSTEM_TRANSFER, true).unwrap();
    let accounts = &published.accounts;
    let read = |address: &Address| svm.get_account(address).unwrap().data;

    let config = read(&client::config_address());
    assert_eq!(config.get(..8), Some(&registry_client::CONFIG_DISCRIMINATOR[..]));
    assert_eq!(ConfigView::parse(&config).unwrap().admin(), &spec_address(&registry_admin().pubkey()));
    assert!(ConfigView::parse(&config).unwrap().organizations_gated());

    let organization = read(&published.organization.address);
    assert_eq!(organization.get(..8), Some(&registry_client::ORGANIZATION_DISCRIMINATOR[..]));
    assert_eq!(OrganizationView::parse(&organization).unwrap().name(), Ok("solana.org"));
    assert_eq!(
        OrganizationView::parse(&organization).unwrap().authority(),
        &spec_address(&published.organization.authority.pubkey())
    );

    let interface = read(&accounts.interface_index);
    assert_eq!(interface.get(..8), Some(&registry_client::INDEX_DISCRIMINATOR[..]));
    let interface = IndexView::parse(&interface).unwrap();
    assert!(interface.approves(&spec_address(&accounts.implementation_index)));
    assert!(!interface.approve_new_versions());

    let implementation = read(&accounts.implementation_index);
    let version = SemverV1 { major: PodU16::new(1), minor: PodU16::new(0), patch: PodU16::new(0) };
    let entry = IndexView::parse(&implementation).unwrap().entry(&version).unwrap();
    assert!(entry.approved && !entry.removed);

    let version_account = read(&accounts.implementation_version);
    assert_eq!(version_account.get(..8), Some(&registry_client::IMPLEMENTATION_DISCRIMINATOR[..]));
    assert_eq!(read(&accounts.interface_version).get(..8), Some(&registry_client::INTERFACE_DISCRIMINATOR[..]));
    assert_eq!(registry_client::VERSION_DOCUMENT_OFFSET, registry::state::version::FIXED_LEN);
    assert!(
        sdp_intents_spec::Implementation::parse(&version_account[registry_client::VERSION_DOCUMENT_OFFSET..]).is_ok()
    );
}
