//! The reader against `read_position_v1` in LiteSVM, over the mainnet USDC vault of the plan tests:
//! the owner's shares, what they are worth, and both mints.

#[allow(dead_code)]
mod common;

use anchor_v2_testing::Signer;
use sdp_intents_planner::{AccountMap, Funder, ReadRequest, ReadResult, ReadStep, Reader};
use sdp_intents_program_testing::{fetch, simulate, Documents};

use common::*;

const SHARE_UNIT: u64 = 1_000_000;

const POSITION_INTERFACE: &str = include_str!("../../../definitions/solana.org/interfaces/vault/position.json");
const POSITION_IMPLEMENTATION: &str =
    include_str!("../../../definitions/solana.org/implementations/kamino/vault/position.json");

/// The builder simulations of the read, and its result.
struct Read {
    simulations: usize,
    result: ReadResult,
}

fn read_position(setup: &Setup) -> Result<Read, String> {
    let intent = format!(
        r#"{{ "spec": "sdp-intents@1.0", "kind": "intent", "interface": "solana.org/vault.position@^1",
             "implementation": "solana.org/kamino.vault.position@^1",
             "inputs": {{ "owner": "{}", "vault": "{VAULT}" }} }}"#,
        setup.wallets.owner.pubkey(),
    );
    let fee_payer = setup.wallets.fee_payer.pubkey();
    let documents = Documents::compile(&[POSITION_INTERFACE], &[POSITION_IMPLEMENTATION], &intent, &fee_payer)?;
    let request = ReadRequest {
        interface: &documents.interface,
        implementation: &documents.implementation,
        intent: &documents.intent,
        funder: Some(Funder::Account(documents.fee_payer)),
    };
    let mut reader = Reader::new(request, sdp_intents_spec::Address([0x5c; 32])).map_err(|error| error.to_string())?;
    let mut accounts = AccountMap::default();
    let mut simulations: usize = 0;

    loop {
        match reader.next(&accounts).map_err(|error| error.to_string())? {
            ReadStep::Fetch(addresses) => {
                let fetched = addresses.iter().map(|address| fetch(&setup.svm, address)).collect();
                accounts.insert_fetched(&addresses, fetched);
            }
            ReadStep::Simulate(simulation) => {
                simulations = simulations.saturating_add(1);
                reader.simulated(simulate(&setup.svm, &simulation)).map_err(|error| error.to_string())?;
            }
            ReadStep::Call(_) => return Err("a program read calls no endpoint".into()),
            ReadStep::Done(result) => return Ok(Read { simulations, result: *result }),
        }
    }
}

fn u64_at(outputs: &[u8], offset: usize) -> Option<u64> {
    outputs.get(offset..).and_then(<[u8]>::first_chunk::<8>).copied().map(u64::from_le_bytes)
}

#[test]
fn reads_the_shares_and_their_value_in_two_rounds() {
    let setup = setup(Holdings { usdc: 0, shares: 50 * SHARE_UNIT }).unwrap();

    let read = read_position(&setup).unwrap();
    let outputs = &read.result.outputs;
    let assets = u64_at(outputs, 8).unwrap();
    println!("position: {}", read.result.message);

    assert_eq!(read.simulations, 2);
    assert_eq!(u64_at(outputs, 0), Some(50 * SHARE_UNIT));
    assert!(assets > 50 * 1_000_000, "a share of this vault is worth more than one USDC: {assets}");
    assert_eq!(outputs.get(16..48), Some(&SHARE_MINT.to_bytes()[..]));
    assert_eq!(outputs.get(48..80), Some(&USDC.to_bytes()[..]));
    assert!(read.result.message.contains("holds 50 shares"));
}

#[test]
fn an_owner_with_no_share_account_holds_nothing() {
    let setup = setup(Holdings { usdc: 0, shares: 0 }).unwrap();

    let outputs = read_position(&setup).unwrap().result.outputs;

    assert_eq!((u64_at(&outputs, 0), u64_at(&outputs, 8)), (Some(0), Some(0)));
}
