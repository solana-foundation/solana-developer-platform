//! The reader over the read definitions: a static read, a program read, and a remote read.

use serde_json::json;

use sdp_intents_compiler::Catalog;
use sdp_intents_spec::builder::{ReadyHeaderV1, ResultKind};
use sdp_intents_spec::wire::PodU16;
use sdp_intents_spec::Address;

use crate::test_support::{account, chain, more_accounts, organization_address, staged, BUILDER, SCRATCH};
use crate::{
    outputs_json, outputs_with_amounts_json, Account, AccountMap, Funder, PlanError, Planner, ReadRequest, ReadResult,
    ReadStep, Reader, SimulationResult,
};

const OWNER: &str = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const VAULT: &str = "HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E";
const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const KVAULT: &str = "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd";
const FUNDER: Address = Address([0x46; 32]);

struct ReadDocuments {
    interface: Vec<u8>,
    implementation: Vec<u8>,
    intent: Vec<u8>,
}

impl ReadDocuments {
    fn compile(interface: &str, implementation: &str, inputs: serde_json::Value) -> Self {
        let mut catalog = Catalog::default().with_publisher("solana.org", organization_address());
        let interface = catalog.compile_interface(interface).unwrap();
        let interface_id = format!("{}@{}", interface.id, interface.version);
        let interface = interface.bytes.clone();
        let implementation = catalog.compile_implementation(implementation).unwrap();
        let implementation_id = format!("{}@{}", implementation.id, implementation.version);
        let implementation = implementation.bytes.clone();
        let intent = json!({
            "spec": "sdp-intents@1.0",
            "kind": "intent",
            "interface": interface_id,
            "implementation": implementation_id,
            "inputs": inputs,
        });
        let intent = catalog.compile_intent(&intent.to_string()).unwrap().bytes;

        Self { interface, implementation, intent }
    }

    fn token_balance() -> Self {
        Self::compile(
            include_str!("../../../definitions/solana.org/interfaces/token/balance.json"),
            include_str!("../../../definitions/solana.org/implementations/splToken/balance.json"),
            json!({ "owner": OWNER, "mint": USDC }),
        )
    }

    fn kamino_position() -> Self {
        let implementation = include_str!("../../../definitions/solana.org/implementations/kamino/vault/position.json");

        Self::compile(
            include_str!("../../../definitions/solana.org/interfaces/vault/position.json"),
            &implementation
                .replace("LNuhpDaM2bKkoaGPMDJ4aALq8CGKNz2Xq336bo6Tafy", &bs58::encode(BUILDER.0).into_string()),
            json!({ "owner": OWNER, "vault": VAULT }),
        )
    }

    fn kamino_vaults() -> Self {
        Self::compile(
            include_str!("../../../definitions/solana.org/interfaces/vault/list.json"),
            include_str!("../../../definitions/solana.org/implementations/kamino/vault/list.json"),
            json!({ "asset": USDC }),
        )
    }

    fn reader(&self) -> Reader<'_> {
        let request = ReadRequest {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            funder: Some(Funder::Simulated(FUNDER)),
        };

        Reader::new(request, SCRATCH).unwrap()
    }
}

fn token_account(amount: u64) -> Account {
    let data = [&[0u8; 64][..], &amount.to_le_bytes(), &[0; 93]].concat();

    Account { owner: account(TOKEN_PROGRAM), lamports: 2_039_280, data }
}

fn mint() -> Account {
    Account { owner: account(TOKEN_PROGRAM), lamports: 1, data: [&[0u8; 44][..], &[6], &[0; 37]].concat() }
}

/// A kvault vault: its discriminator, then its share mint at byte 184.
fn vault(share_mint: Address) -> Account {
    let discriminator = [0xe4, 0xc4, 0x52, 0xa5, 0x62, 0xd2, 0xeb, 0x98];
    let data = [&discriminator[..], &[0; 176], &share_mint.0, &[0; 64]].concat();

    Account { owner: account(KVAULT), lamports: 1, data }
}

/// Answers each fetch from `held`, and fails on any other step.
fn fetch_until_done(reader: &mut Reader<'_>, chain: &mut AccountMap, held: &AccountMap) -> Result<ReadStep, PlanError> {
    loop {
        match reader.next(&*chain)? {
            ReadStep::Fetch(addresses) => {
                let fetched = addresses.iter().map(|address| held.get(address).cloned()).collect();
                chain.insert_fetched(&addresses, fetched);
            }
            other @ (ReadStep::Simulate(_) | ReadStep::Call(_) | ReadStep::Done(_)) => return Ok(other),
        }
    }
}

fn done(step: ReadStep) -> ReadResult {
    match step {
        ReadStep::Done(result) => *result,
        other @ (ReadStep::Fetch(_) | ReadStep::Simulate(_) | ReadStep::Call(_)) => {
            panic!("the read is not done: {other:?}")
        }
    }
}

fn ata(owner: &str, mint: &str) -> Address {
    sdp_intents_engine::associated_token_account(&account(owner), &account(mint), &account(TOKEN_PROGRAM)).unwrap()
}

#[test]
fn a_static_read_takes_the_amount_from_the_token_account_in_one_fetch() {
    let documents = ReadDocuments::token_balance();
    let mut reader = documents.reader();
    let mut held = AccountMap::default();
    held.insert_fetched(&[account(USDC), ata(OWNER, USDC)], vec![Some(mint()), Some(token_account(1_500_000))]);

    let ReadStep::Fetch(first) = reader.next(&chain()).unwrap() else { panic!("the read fetches first") };
    let mut fetched = chain();
    fetched.insert_fetched(&first, first.iter().map(|address| held.get(address).cloned()).collect());
    let result = done(reader.next(&fetched).unwrap());
    let interface = sdp_intents_spec::Interface::parse(&documents.interface).unwrap();

    assert_eq!(first.len(), 2);
    assert_eq!(
        outputs_json(&interface, &result.outputs).unwrap(),
        *json!({ "amount": "1500000" }).as_object().unwrap()
    );
    assert_eq!(result.message, format!("{OWNER} holds 1.5 of {USDC} in its associated token account"));
    assert_eq!(
        outputs_with_amounts_json(&interface, &result.outputs, &result.amounts).unwrap(),
        *json!({ "amount": { "amount": "1500000", "decimals": 6, "uiAmountString": "1.5", "mint": USDC } })
            .as_object()
            .unwrap()
    );
}

#[test]
fn a_missing_token_account_reads_as_its_absent_value() {
    let documents = ReadDocuments::token_balance();
    let mut reader = documents.reader();
    let mut held = AccountMap::default();
    held.insert_fetched(&[account(USDC)], vec![Some(mint())]);

    let result = done(fetch_until_done(&mut reader, &mut chain(), &held).unwrap());

    assert_eq!(result.outputs, 0u64.to_le_bytes());
}

#[test]
fn a_program_read_runs_its_builder_over_its_rounds() {
    let documents = ReadDocuments::kamino_position();
    let share_mint = Address([9; 32]);
    let reserve = Address([8; 32]);
    let mut reader = documents.reader();
    let mut held = AccountMap::default();
    held.insert_fetched(&[account(VAULT)], vec![Some(vault(share_mint))]);
    let mut chain = chain();

    let ReadStep::Simulate(first) = fetch_until_done(&mut reader, &mut chain, &held).unwrap() else {
        panic!("the read simulates its builder")
    };
    reader.simulated(more_accounts(&[reserve])).unwrap();
    let ReadStep::Simulate(second) = reader.next(&chain).unwrap() else { panic!("the builder runs a second round") };
    let outputs =
        [&40_000u64.to_le_bytes()[..], &42_000_000u64.to_le_bytes(), &share_mint.0, &account(USDC).0].concat();
    reader.simulated(ready_with_outputs(&[&outputs])).unwrap();

    let ReadStep::Fetch(mints) = reader.next(&chain).unwrap() else { panic!("the read fetches the output mints") };
    let decimals = |decimals: u8| Account { data: [&[0u8; 44][..], &[decimals], &[0; 37]].concat(), ..mint() };
    chain.insert_fetched(&[share_mint, account(USDC)], vec![Some(decimals(3)), Some(decimals(6))]);
    let result = done(reader.next(&chain).unwrap());

    assert_eq!(first.state.first().map(|(address, _)| *address), Some(FUNDER));
    assert!(second.transaction.accounts().contains(&reserve));
    assert_eq!(mints, [share_mint, account(USDC)]);
    assert_eq!(result.outputs, outputs);
    assert!(
        result.message.contains("holds 40 shares") && result.message.ends_with(&format!("worth about 42 of {USDC}"))
    );
}

#[test]
fn a_program_read_refuses_a_builder_that_builds() {
    let documents = ReadDocuments::kamino_position();
    let mut reader = documents.reader();
    let mut held = AccountMap::default();
    held.insert_fetched(&[account(VAULT)], vec![Some(vault(Address([9; 32])))]);

    fetch_until_done(&mut reader, &mut chain(), &held).unwrap();

    assert_eq!(reader.simulated(crate::test_support::ready_with_rent_payer()), Err(PlanError::ReadBuilt));
}

#[test]
fn a_remote_read_takes_the_endpoint_outputs_by_type() {
    let documents = ReadDocuments::kamino_vaults();
    let listed = [VAULT, USDC];
    let mut reader = documents.reader();
    let mut chain = chain();

    let ReadStep::Call(call) = fetch_until_done(&mut reader, &mut chain, &AccountMap::default()).unwrap() else {
        panic!("the read calls its endpoint")
    };
    reader.called(json!({ "vaults": listed }).as_object().unwrap()).unwrap();
    let result = done(reader.next(&chain).unwrap());
    let interface = sdp_intents_spec::Interface::parse(&documents.interface).unwrap();

    assert_eq!(call.url, "http://127.0.0.1:8791/kamino/vaults");
    assert_eq!(outputs_json(&interface, &result.outputs).unwrap(), *json!({ "vaults": listed }).as_object().unwrap());
}

#[test]
fn a_remote_read_refuses_an_output_of_another_type() {
    let documents = ReadDocuments::kamino_vaults();
    let mut reader = documents.reader();

    fetch_until_done(&mut reader, &mut chain(), &AccountMap::default()).unwrap();

    assert_eq!(reader.called(json!({ "vaults": ["12"] }).as_object().unwrap()), Err(PlanError::ReadOutput(0)));
}

#[test]
fn a_plan_refuses_a_read_interface() {
    let documents = ReadDocuments::token_balance();
    let payer = account(OWNER);
    let request = crate::PlanRequest {
        intents: vec![crate::IntentDocuments {
            interface: &documents.interface,
            implementation: &documents.implementation,
            intent: &documents.intent,
            witnesses: &[],
            stated_steps: &[],
        }],
        payers: crate::Payers { fee: &payer, rent: &payer },
        priority_fee_lamports: 0,
        valid_for_seconds: 60,
        flow: None,
        labels: None,
    };

    assert!(matches!(Planner::new(&request, SCRATCH), Err(PlanError::ReadInterface)));
}

fn ready_with_outputs(outputs: &[&[u8]]) -> SimulationResult {
    let outputs = outputs.concat();
    let header = ReadyHeaderV1 {
        num_instructions: 0,
        num_signers: 0,
        outputs_len: PodU16::new(u16::try_from(outputs.len()).unwrap()),
        num_bumps: 0,
    };

    staged(ResultKind::Ready, &[bytemuck::bytes_of(&header), &outputs].concat())
}
