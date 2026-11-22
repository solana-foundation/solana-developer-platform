use super::labels::{list_changes, ListChanges};
use sdp_intents_client::json::base58;
use sdp_intents_registry_client::LabelEntry;

use std::path::PathBuf;

use super::*;
use crate::lint::compile_tree;
use crate::settings::{read_settings, TreeSettings};
use crate::tree::Tree;

const SIGNER: Address = Address([1; 32]);
const VAULT: Address = Address([2; 32]);

fn definitions() -> Tree {
    Tree::read(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../definitions")).unwrap()
}

/// The registry config, gated to `admin` or open.
fn config(admin: Address, gated: bool) -> HashMap<Address, Account> {
    let data = [registry::CONFIG_DISCRIMINATOR.as_slice(), &admin.0, &[u8::from(gated)]].concat();
    let account = Account { owner: registry::REGISTRY_PROGRAM, lamports: 1, data };

    HashMap::from([(registry::config_address().unwrap(), account)])
}

fn descriptions(tree: &Tree, settings: &TreeSettings) -> Vec<String> {
    let compiled = compile_tree(tree);
    let accounts = config(SIGNER, true);
    let sync = Sync {
        catalog: &compiled.catalog,
        organizations: &settings.organizations,
        indexes: &settings.indexes,
        lists: &[],
        accounts: &accounts,
        writer: SIGNER,
        authority: SIGNER,
    };

    sync.steps().unwrap().into_iter().map(|step| step.description).collect()
}

fn creator(accounts: &HashMap<Address, Account>, authority: Address) -> Result<StepSigner, String> {
    let tree = definitions();
    let compiled = compile_tree(&tree);
    let settings = read_settings(&tree).unwrap();
    let sync = Sync {
        catalog: &compiled.catalog,
        organizations: &settings.organizations,
        indexes: &settings.indexes,
        lists: &[],
        accounts,
        writer: SIGNER,
        authority,
    };

    sync.organization_creator("solana.org")
}

#[test]
fn the_admin_creates_each_organization_while_the_registry_gates_them() {
    assert_eq!(creator(&config(SIGNER, true), VAULT), Ok(StepSigner::Writer));
    assert_eq!(creator(&config(VAULT, true), VAULT), Ok(StepSigner::Authority));
    assert!(creator(&config(Address([3; 32]), true), VAULT).unwrap_err().contains("only the registry admin"));
    assert_eq!(creator(&config(Address([3; 32]), false), VAULT), Ok(StepSigner::Writer));
    assert!(creator(&HashMap::new(), VAULT).unwrap_err().contains("no config"));
}

/// An empty registry needs the organizations first, then each interface, then each
/// implementation's index and approval before its version, and the version approvals last.
#[test]
fn plans_an_empty_registry_in_the_order_that_it_accepts() {
    let tree = definitions();
    let steps = descriptions(&tree, &read_settings(&tree).unwrap());
    let position = |text: &str| steps.iter().position(|step| step == text).unwrap();
    let (organizations, rest) = steps.split_at(tree.organizations().len());

    assert!(organizations.iter().all(|step| step.starts_with("create the organization ")));
    assert!(organizations.contains(&"create the organization solana.org".to_owned()));
    assert!(!rest.iter().any(|step| step.starts_with("create the organization ")));
    assert!(
        position("publish solana.org/token.transfer@1.0.0")
            < position("create the implementation index solana.org/system.token.transfer")
    );

    assert!(
        position("approve solana.org/system.token.transfer for solana.org/token.transfer")
            < position("publish solana.org/system.token.transfer@1.0.0")
    );

    assert!(steps.last().is_some_and(|step| step.starts_with("set the head of ")));
    assert_eq!(steps.iter().collect::<std::collections::HashSet<_>>().len(), steps.len());
}

/// The registry's rule, applied as a sync's steps apply it: each removal, then each add, which
/// fails on a label that another address holds.
fn apply_list(held: &[LabelEntry], changes: &ListChanges) -> Result<Vec<LabelEntry>, String> {
    let mut list: Vec<LabelEntry> =
        held.iter().filter(|entry| !changes.removed.contains(&entry.address)).cloned().collect();

    for entry in &changes.added {
        let holders = list.iter().map(|held| (held.address, held.label.as_str()));

        if sdp_intents_spec::labels::label_taken(holders, &entry.address, &entry.label) {
            return Err(format!("`{}` is taken", entry.label));
        }

        list.retain(|held| held.address != entry.address);
        list.push(entry.clone());
    }

    Ok(list)
}

fn entry(byte: u8, label: &str) -> LabelEntry {
    LabelEntry { address: Address([byte; 32]), label: label.to_owned(), kind: "mint".to_owned() }
}

/// Before the removals took every changed entry, a swap of two labels between addresses that
/// stay in the list failed at its first add.
#[test]
fn a_sync_swaps_two_labels() {
    let held = [entry(1, "USDC"), entry(2, "USDC.e")];
    let wanted = [entry(1, "USDC.e"), entry(2, "USDC")];

    let mut synced = apply_list(&held, &list_changes(&held, &wanted)).unwrap();
    synced.sort_by_key(|entry| entry.address.0);
    assert_eq!(synced, wanted);
}

proptest::proptest! {
    #[test]
    fn a_sync_reaches_any_list_from_any_list(
        held in proptest::collection::btree_map(0u8..8, 0u8..8, 0..8),
        wanted in proptest::collection::btree_map(0u8..8, 0u8..8, 0..8),
    ) {
        let unique = |list: &std::collections::BTreeMap<u8, u8>| {
            let mut seen = std::collections::BTreeSet::new();
            list.iter().filter(|(_, label)| seen.insert(**label)).map(|(address, label)| entry(*address, &label.to_string())).collect::<Vec<_>>()
        };

        let (held, wanted) = (unique(&held), unique(&wanted));

        let mut synced = apply_list(&held, &list_changes(&held, &wanted)).unwrap();
        synced.sort_by_key(|entry| entry.address.0);
        proptest::prop_assert_eq!(synced, wanted);
    }
}

/// Every step before the moves needs the signer to be the authority.
#[test]
fn moves_each_authority_last() {
    let tree = definitions();
    let mut settings = read_settings(&tree).unwrap();
    settings.organizations.push(OrganizationSettings { organization: "solana.org".into(), authority: Some(VAULT) });
    settings.indexes.iter_mut().for_each(|index| index.head = None);

    let token_transfer = settings.indexes.iter_mut().find(|index| index.id.name == "token.transfer").unwrap();
    token_transfer.approve_authority = VAULT;
    let steps = descriptions(&tree, &settings);
    let vault = base58(&VAULT);

    let [.., approve_move, organization_move] = steps.as_slice() else { panic!("the plan has no moves") };

    assert_eq!(*approve_move, format!("move the approve authority of solana.org/token.transfer to {vault}"));
    assert_eq!(*organization_move, format!("move the authority of solana.org to {vault}"));
}
