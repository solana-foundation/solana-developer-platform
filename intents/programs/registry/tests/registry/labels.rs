//! Labels lists: a user's book and an organization's lists, as `add_labels` and `remove_labels`
//! change them.

use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use registry::RegistryError;
use sdp_intents_registry_client as registry_client;
use sdp_intents_registry_client::{LabelEntry, RegistryInstruction};
use sdp_intents_spec::labels::Labels;

use sdp_intents_planner::PlanRequest;
use sdp_intents_program_testing::{definitions, prepare, prepare_request, verify, verify_labeled, Documents};

use crate::fixture::{DocumentTarget, Organization};
use crate::intents::{catalog, publish_transfer, spec_address};
use crate::svm::{failure, funded, send, send_plan, svm, Failure, SOL};

const LABELS_ADD: &str = include_str!("../../../../definitions/solana.org/interfaces/labels/add.json");
const SDP_LABELS_ADD: &str = include_str!("../../../../definitions/solana.org/implementations/sdp/labels/add.json");

fn solana(instruction: RegistryInstruction) -> Instruction {
    let accounts = instruction
        .accounts
        .iter()
        .map(|meta| AccountMeta {
            pubkey: Address::new_from_array(meta.address.0),
            is_signer: meta.role.signer(),
            is_writable: meta.role.writable(),
        })
        .collect();

    Instruction { program_id: registry::ID, accounts, data: instruction.data }
}

fn entry(address: &Address, label: &str, kind: &str) -> LabelEntry {
    LabelEntry { address: spec_address(address), label: label.to_owned(), kind: kind.to_owned() }
}

fn add(
    svm: &mut LiteSVM,
    signer: &Keypair,
    owner: &Address,
    name: &str,
    entries: &[LabelEntry],
) -> Result<(), Failure> {
    let owner = spec_address(owner);
    let signer_address = spec_address(&signer.pubkey());
    let add = registry_client::add_labels(&signer_address, &signer_address, &owner, name, entries)
        .map_err(|error| failure(error.to_string()))?;

    send(svm, &[solana(add)], &[signer]).map(drop)
}

fn list(svm: &LiteSVM, owner: &Address, name: &str) -> Vec<u8> {
    let address = registry_client::labels_address(&spec_address(owner), name).ok();

    address
        .and_then(|address| svm.get_account(&Address::new_from_array(address.0)))
        .map(|account| account.data)
        .unwrap_or_default()
}

#[test]
fn a_user_writes_a_book_of_one_label_for_each_address() {
    let mut svm = svm().unwrap();
    let user = funded(&mut svm, SOL).unwrap();
    let [usdc, vault, fake] = [Address::new_unique(), Address::new_unique(), Address::new_unique()];

    let entries = [entry(&usdc, "USDC", "mint"), entry(&vault, "Kamino USDC", "kamino.vault")];
    add(&mut svm, &user, &user.pubkey(), "", &entries).unwrap();

    let data = list(&svm, &user.pubkey(), "");
    let book = Labels::parse(&data).unwrap();
    assert_eq!(book.entries.len(), 2);
    assert_eq!(book.kinds.len(), 2);
    let usdc_entry = book.hinted(0, &spec_address(&usdc)).unwrap();
    assert_eq!((usdc_entry.label(), book.kind(usdc_entry)), (Ok("USDC"), Ok("mint")));

    // Another address cannot take a label that the book holds, so two addresses never read the same.
    let taken = add(&mut svm, &user, &user.pubkey(), "", &[entry(&fake, "USDC", "mint")]).unwrap_err();
    assert!(taken.is(RegistryError::LabelTaken), "{taken}");

    // A new label for the same address replaces the old one.
    add(&mut svm, &user, &user.pubkey(), "", &[entry(&usdc, "USD Coin", "mint")]).unwrap();
    let data = list(&svm, &user.pubkey(), "");
    let book = Labels::parse(&data).unwrap();
    assert_eq!(book.entries.len(), 2);
    assert_eq!(book.hinted(0, &spec_address(&usdc)).unwrap().label(), Ok("USD Coin"));

    let recipient = spec_address(&user.pubkey());
    let remove =
        registry_client::remove_labels(&recipient, &recipient, &recipient, "", &[spec_address(&usdc)]).unwrap();
    send(&mut svm, &[solana(remove)], &[&user]).unwrap();
    let data = list(&svm, &user.pubkey(), "");
    let book = Labels::parse(&data).unwrap();
    assert_eq!(book.entries.len(), 1);
    assert!(book.find(&spec_address(&vault)).is_some());
}

#[test]
fn only_the_owner_or_its_organization_authority_changes_a_list() {
    let mut svm = svm().unwrap();
    let user = funded(&mut svm, SOL).unwrap();
    let other = funded(&mut svm, SOL).unwrap();
    let usdc = Address::new_unique();

    let refused = add(&mut svm, &other, &user.pubkey(), "", &[entry(&usdc, "USDC", "mint")]).unwrap_err();
    assert!(refused.is(RegistryError::WrongAccount), "{refused}");

    let organization = Organization::create(&mut svm, "solana.org").unwrap();
    let organization_address = organization.address;
    let tokens = [entry(&usdc, "USDC", "mint")];
    add(&mut svm, &organization.authority, &organization_address, "tokens", &tokens).unwrap();
    assert_eq!(Labels::parse(&list(&svm, &organization_address, "tokens")).unwrap().entries.len(), 1);

    let refused = add(&mut svm, &other, &organization_address, "tokens", &tokens).unwrap_err();
    assert!(refused.is(RegistryError::WrongAuthority), "{refused}");
}

/// A user labels an address with the `labels.add` intent, whose message shows the address in full.
/// A transfer to it then prints the label, and a verifier with the user's book renders the same.
#[test]
fn a_transfer_prints_a_label_that_the_user_added_by_intent() {
    let mut svm = svm().unwrap();
    let published = publish_transfer(&mut svm, definitions::SYSTEM_TRANSFER, true).unwrap();
    let organization = &published.organization;
    let mut labels_catalog = catalog(organization);
    let interface = labels_catalog.compile_interface(LABELS_ADD).unwrap().bytes.clone();
    let implementation = labels_catalog.compile_implementation(SDP_LABELS_ADD).unwrap().bytes.clone();
    let interface_index = organization.create_interface(&mut svm, "labels.add").unwrap();
    organization.publish(&mut svm, "labels.add", &interface, None).unwrap();
    let implementation_index =
        organization.create_implementation(&mut svm, "sdp.labels.add", &interface_index).unwrap();
    organization.publish(&mut svm, "sdp.labels.add", &implementation, Some(interface_index)).unwrap();
    let version = DocumentTarget::of(&implementation).unwrap().version;
    organization.approve(&mut svm, &organization.approval(&interface_index, &implementation_index), &version).unwrap();

    let user = funded(&mut svm, 10 * SOL).unwrap();
    let treasury = Address::new_unique();
    let add = format!(
        r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/labels.add@^1",
             "implementation": "solana.org/sdp.labels.add@^1",
             "inputs": {{ "owner": "{}", "addresses": ["{treasury}"], "labels": ["Treasury"], "kinds": ["wallet"] }} }}"#,
        user.pubkey()
    );
    let intent = labels_catalog.compile_intent(&add).unwrap().bytes;
    let documents = Documents { interface, implementation, intent, fee_payer: spec_address(&user.pubkey()) };
    let plan = prepare(&svm, &documents).unwrap();
    assert!(
        plan.message.starts_with(&format!("label [{treasury}] as [Treasury], of kinds [wallet]")),
        "{}",
        plan.message
    );
    send_plan(&mut svm, &plan, &[&user]).unwrap();

    let book = registry_client::labels_address(&spec_address(&user.pubkey()), "").unwrap();
    let transfer = format!(
        r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/token.transfer@^1",
             "implementation": "solana.org/system.token.transfer@^1",
             "inputs": {{ "from": "{}", "to": "{treasury}", "mint": "11111111111111111111111111111111", "amount": "{SOL}" }} }}"#,
        user.pubkey()
    );
    let documents = published.compile(&transfer, &user.pubkey()).unwrap();
    let request = PlanRequest { labels: Some(book), ..documents.request() };
    let plan = prepare_request(&svm, &request, Vec::new()).unwrap();
    assert!(
        plan.message.starts_with(&format!("transfer 1 SOL from {} to Treasury ||", user.pubkey())),
        "{}",
        plan.message
    );

    let verified = verify_labeled(&svm, &plan.transaction, &[], Some(&book)).unwrap();
    assert_eq!(verified.message, plan.message);
    assert_ne!(verify(&svm, &plan.transaction).unwrap().message, plan.message);

    send_plan(&mut svm, &plan, &[&user]).unwrap();

    // Another sender's request and verifier cannot print this user's labels in its own text (F45).
    let other = funded(&mut svm, 10 * SOL).unwrap();
    let other_transfer = transfer.replace(&user.pubkey().to_string(), &other.pubkey().to_string());
    let documents = published.compile(&other_transfer, &other.pubkey()).unwrap();
    let refused = prepare_request(&svm, &PlanRequest { labels: Some(book), ..documents.request() }, Vec::new());
    assert!(matches!(refused, Err(sdp_intents_planner::PlanError::NotTheSignersBook(_))), "{refused:?}");

    let unlabeled = prepare_request(&svm, &documents.request(), Vec::new()).unwrap();
    assert!(verify_labeled(&svm, &unlabeled.transaction, &[], Some(&book)).is_err());
}
