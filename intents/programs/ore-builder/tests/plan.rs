//! The planner against ore-builder in LiteSVM, over the ORE mainnet program and a board in an open
//! round: a new miner's deploy, a deploy that checkpoints the miner's last round first, and
//! refusals. Each plan is sent, signed by the owner, with another wallet as the fee payer.

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use base64::Engine as _;
use solana_account::Account;
use solana_address::Address;

use ore_builder::refusals::{Refusal, ALREADY_DEPLOYED, MAX_SPEND_EXCEEDED};
use ore_builder::state::MINER_LEN;
use sdp_intents_planner::{Plan, PlanError};
use sdp_intents_program_testing::{built, fixture_program, prepare, send, Documents};

const ORE: Address = Address::from_str_const("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
const BOARD: Address = Address::from_str_const("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");

const BUILDER_PROGRAM: &[u8] = include_bytes!("../../target/deploy/ore_builder.so");
const FIXTURE_ACCOUNTS: &str = include_str!("../fixtures/accounts.json");
const INTERFACE: &str = include_str!("../../../definitions/ore.com/interfaces/miner.deploy/1.0.0.json");
const IMPLEMENTATION: &str = include_str!("../../../definitions/ore.com/implementations/ore-deploy/1.0.0.json");

const SOL: u64 = 1_000_000_000;
const AMOUNT: u64 = 10_000_000;
/// The lamports that ORE moves into a new miner, which then holds them for its checkpoints.
const CHECKPOINT_FEE: u64 = 10_000;
const MINER_DISCRIMINATOR: u8 = 103;
const MINER_ROUND_ID: usize = 664;

const CHECKPOINT: u8 = 2;
const DEPLOY: u8 = 6;

struct Wallets {
    fee_payer: Keypair,
    owner: Keypair,
}

struct Setup {
    svm: LiteSVM,
    wallets: Wallets,
}

fn debug(error: impl core::fmt::Debug) -> String {
    format!("{error:?}")
}

fn setup() -> Result<Setup, String> {
    let mut svm = sdp_intents_program_testing::svm()?;
    svm.add_program(ore_builder::id(), BUILDER_PROGRAM).map_err(debug)?;
    svm.add_program(ORE, &fixture_program(env!("CARGO_MANIFEST_DIR"), "ore.so")?).map_err(debug)?;
    load_fixture_accounts(&mut svm)?;

    let wallets = Wallets { fee_payer: Keypair::new(), owner: Keypair::new() };

    for wallet in [&wallets.fee_payer, &wallets.owner] {
        svm.airdrop(&wallet.pubkey(), SOL).map_err(|failed| format!("{:?}", failed.err))?;
    }

    Ok(Setup { svm, wallets })
}

/// Every account of `accounts.json`, the clock included, so the board's round is open.
fn load_fixture_accounts(svm: &mut LiteSVM) -> Result<(), String> {
    let entries: serde_json::Value = serde_json::from_str(FIXTURE_ACCOUNTS).map_err(debug)?;
    let entries = entries.as_array().ok_or("the fixture is not a list")?;

    entries.iter().try_for_each(|entry| {
        let text = |value: &serde_json::Value| value.as_str().map(str::to_owned).ok_or("a field is not a string");
        let account = &entry["account"];
        let encoded = account["data"].get(0).ok_or("an account has no data")?;
        let data = base64::engine::general_purpose::STANDARD.decode(text(encoded)?).map_err(debug)?;
        let owner: Address = text(&account["owner"])?.parse().map_err(debug)?;
        let lamports = account["lamports"].as_u64().ok_or("lamports are not a number")?;
        let address: Address = text(&entry["pubkey"])?.parse().map_err(debug)?;

        svm.set_account(address, Account { lamports, data, owner, executable: false, rent_epoch: 0 }).map_err(debug)
    })
}

fn board_round(svm: &LiteSVM) -> Result<u64, String> {
    let board = svm.get_account(&BOARD).ok_or("no board")?;
    let round = board.data.get(8..16).and_then(|bytes| bytes.first_chunk::<8>()).ok_or("no round id")?;

    Ok(u64::from_le_bytes(*round))
}

fn miner_address(owner: &Address) -> Address {
    Address::find_program_address(&[b"miner", owner.as_ref()], &ORE).0
}

/// A miner that played `round` and did not checkpoint it.
fn miner_of_round(svm: &LiteSVM, owner: &Address, round: u64) -> Account {
    let checkpoint_id = round.saturating_sub(1);
    let head = [&[MINER_DISCRIMINATOR, 0, 0, 0, 0, 0, 0, 0][..], owner.as_ref(), &1u64.to_le_bytes()].concat();
    let fees = [checkpoint_id.to_le_bytes(), CHECKPOINT_FEE.to_le_bytes()].concat();
    let mut data = [head, fees].concat();
    data.resize(MINER_ROUND_ID, 0);
    data.extend_from_slice(&round.to_le_bytes());
    data.resize(MINER_LEN, 0);

    let lamports = svm.minimum_balance_for_rent_exemption(MINER_LEN).saturating_add(CHECKPOINT_FEE);

    Account { lamports, data, owner: ORE, executable: false, rent_epoch: 0 }
}

fn documents(wallets: &Wallets, squares: &[u8], max_spend: u64) -> Result<Documents, String> {
    let squares = squares.iter().map(u8::to_string).collect::<Vec<_>>().join(", ");
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "ore.com/miner.deploy@^1",
  "implementation": "ore.com/ore-deploy@^1",
  "inputs": {{ "owner": "{}", "amount": "{AMOUNT}", "squares": [{squares}], "maxSpend": "{max_spend}" }},
  "options": {{ "verifyIntent": false }}
}}"#,
        wallets.owner.pubkey(),
    );

    Documents::compile(&[INTERFACE], &[IMPLEMENTATION], &intent, &wallets.fee_payer.pubkey())
}

/// The first data byte of each built instruction, which names the ORE instruction.
fn ore_instructions(plan: &Plan) -> Vec<u8> {
    built(plan).iter().filter_map(|instruction| instruction.data.first().copied()).collect()
}

fn refused(refusal: Refusal) -> Option<PlanError> {
    Some(PlanError::Refused { code: refusal.code.into(), message: refusal.message.into() })
}

#[test]
fn a_new_owner_deploys_and_pays_for_the_miner() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let plan = prepare(&svm, &documents(&wallets, &[0, 4, 24], SOL).unwrap()).unwrap();

    assert_eq!(ore_instructions(&plan), [DEPLOY]);
    assert!(plan.message.ends_with(" | checked onchain: guarantees"), "{}", plan.message);

    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    let spent = SOL - svm.get_balance(&wallets.owner.pubkey()).unwrap();
    let miner_rent = svm.minimum_balance_for_rent_exemption(MINER_LEN);
    assert_eq!(spent, 3 * AMOUNT + CHECKPOINT_FEE + miner_rent);
    assert!(svm.get_account(&miner_address(&wallets.owner.pubkey())).is_some());
}

#[test]
fn a_miner_that_owes_a_checkpoint_checkpoints_first() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();
    let last_round = board_round(&svm).unwrap() - 1;
    svm.set_account(miner_address(&owner), miner_of_round(&svm, &owner, last_round)).unwrap();

    let plan = prepare(&svm, &documents(&wallets, &[7], SOL).unwrap()).unwrap();
    assert_eq!(ore_instructions(&plan), [CHECKPOINT, DEPLOY]);

    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    let miner = svm.get_account(&miner_address(&wallets.owner.pubkey())).unwrap();
    let round = miner.data.get(MINER_ROUND_ID..).and_then(|bytes| bytes.first_chunk::<8>()).unwrap();
    assert_eq!(u64::from_le_bytes(*round), last_round + 1);
}

#[test]
fn a_spend_above_max_spend_is_refused() {
    let Setup { svm, wallets } = setup().unwrap();

    let result = prepare(&svm, &documents(&wallets, &[0, 1], 2 * AMOUNT).unwrap());

    assert_eq!(result.err(), refused(MAX_SPEND_EXCEEDED));
}

#[test]
fn a_second_deploy_on_a_square_is_refused() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let plan = prepare(&svm, &documents(&wallets, &[3], SOL).unwrap()).unwrap();
    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();
    svm.expire_blockhash();

    let result = prepare(&svm, &documents(&wallets, &[3, 5], SOL).unwrap());

    assert_eq!(result.err(), refused(ALREADY_DEPLOYED));
}
