//! The planner against ore-builder in LiteSVM, over the ORE mainnet program and a board in an open
//! round: a new miner's deploy, a deploy that checkpoints the miner's last round first, and
//! refusals. Each plan is sent, signed by the owner, with another wallet as the fee payer.

mod common;

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::Signer;
use solana_account::Account;
use solana_address::Address;

use common::{refused, Setup, Wallets, SOL};
use ore_builder::refusals::{ALREADY_DEPLOYED, MAX_SPEND_EXCEEDED};
use ore_builder::state::MINER_LEN;
use sdp_intents_planner::Plan;
use sdp_intents_program_testing::{built, prepare, send, Documents};

const ORE: Address = Address::from_str_const("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
const BOARD: Address = Address::from_str_const("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");

const FIXTURE_ACCOUNTS: &str = include_str!("../fixtures/accounts.json");
const INTERFACE: &str = include_str!("../../../definitions/ore.com/interfaces/miner/deploy.json");
const IMPLEMENTATION: &str = include_str!("../../../definitions/ore.com/implementations/ore/miner/deploy.json");

const AMOUNT: u64 = 10_000_000;
/// The rent-exempt minimum of an account with no data.
const PREFUNDED_LAMPORTS: u64 = 890_880;
/// The lamports that ORE moves into a new miner, which then holds them for its checkpoints.
const CHECKPOINT_FEE: u64 = 10_000;
const MINER_DISCRIMINATOR: u8 = 103;
const MINER_ROUND_ID: usize = 664;

const CHECKPOINT: u8 = 2;
const DEPLOY: u8 = 6;

/// The fixture's clock keeps the board's round open.
fn setup() -> Result<Setup, String> {
    common::setup(ORE, "ore.so", FIXTURE_ACCOUNTS)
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
  "implementation": "ore.com/ore.miner.deploy@^1",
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

/// Anyone can send lamports to an owner's miner and automation addresses before ORE creates them.
/// Neither is created yet, so the first deploy still runs, and ORE creates the miner over them.
#[test]
fn a_new_owner_deploys_when_its_miner_and_automation_hold_only_lamports() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();
    let automation = Address::find_program_address(&[b"automation", owner.as_ref()], &ORE).0;
    svm.airdrop(&miner_address(&owner), PREFUNDED_LAMPORTS).unwrap();
    svm.airdrop(&automation, PREFUNDED_LAMPORTS).unwrap();

    let plan = prepare(&svm, &documents(&wallets, &[0], SOL).unwrap()).unwrap();
    assert_eq!(ore_instructions(&plan), [DEPLOY]);

    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();
    assert_eq!(svm.get_account(&miner_address(&owner)).map(|miner| miner.owner), Some(ORE));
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
