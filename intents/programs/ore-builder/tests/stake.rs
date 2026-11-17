//! The planner against ore-builder in LiteSVM, over the ORE Stake mainnet program and its treasury
//! and vesting accounts at one slot: a first deposit and a later one, a deposit that keeps the
//! auto-compound fee, and a refusal. Each plan is sent, signed by the owner, with another wallet as the fee payer.

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use base64::Engine as _;
use solana_account::Account;
use solana_address::Address;

use ore_builder::refusals::INSUFFICIENT_ORE;
use sdp_intents_planner::PlanError;
use sdp_intents_program_testing::{fixture_program, prepare, send, Documents};

const STAKE: Address = Address::from_str_const("stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH");
const MINT: Address = Address::from_str_const("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const BUILDER_PROGRAM: &[u8] = include_bytes!("../../target/deploy/ore_builder.so");
const FIXTURE_ACCOUNTS: &str = include_str!("../fixtures/stake-accounts.json");
const INTERFACE: &str = include_str!("../../../definitions/ore.com/interfaces/stake.deposit/1.0.0.json");
const IMPLEMENTATION: &str = include_str!("../../../definitions/ore.com/implementations/ore-stake-deposit/1.0.0.json");

const SOL: u64 = 1_000_000_000;
const HELD: u64 = 50_000_000_000;
const AMOUNT: u64 = 20_000_000_000;
const COMPOUND_FEE: u64 = 7_000;

const STAKE_DISCRIMINATOR: u8 = 108;
const STAKE_LEN: usize = 120;
const STAKE_BALANCE: usize = 40;
const STAKE_COMPOUND_FEE: usize = 48;
const TOKEN_ACCOUNT_LEN: usize = 165;
const TOKEN_ACCOUNT_AMOUNT: usize = 64;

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

/// An owner who holds `HELD` ORE in its associated token account.
fn setup() -> Result<Setup, String> {
    let mut svm = sdp_intents_program_testing::svm()?;
    svm.add_program(ore_builder::id(), BUILDER_PROGRAM).map_err(debug)?;
    svm.add_program(STAKE, &fixture_program(env!("CARGO_MANIFEST_DIR"), "stake.so")?).map_err(debug)?;
    load_fixture_accounts(&mut svm)?;

    let wallets = Wallets { fee_payer: Keypair::new(), owner: Keypair::new() };

    for wallet in [&wallets.fee_payer, &wallets.owner] {
        svm.airdrop(&wallet.pubkey(), SOL).map_err(|failed| format!("{:?}", failed.err))?;
    }

    let owner = wallets.owner.pubkey();
    let token_account = token_account(&svm, &owner, HELD);
    svm.set_account(associated_token_address(&owner), token_account).map_err(debug)?;

    Ok(Setup { svm, wallets })
}

/// Every account of `stake-accounts.json`, the clock included, so ORE Stake vests from that slot.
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

fn associated_token_address(owner: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), MINT.as_ref()], &ASSOCIATED_TOKEN).0
}

fn stake_address(owner: &Address) -> Address {
    Address::find_program_address(&[b"stake", owner.as_ref()], &STAKE).0
}

/// An initialized SPL Token account of `owner` that holds `amount` ORE.
fn token_account(svm: &LiteSVM, owner: &Address, amount: u64) -> Account {
    let mut data = [MINT.as_ref(), owner.as_ref(), &amount.to_le_bytes()].concat();
    data.resize(TOKEN_ACCOUNT_LEN, 0);

    if let Some(state) = data.get_mut(108) {
        *state = 1;
    }

    let lamports = svm.minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_LEN);

    Account { lamports, data, owner: TOKEN, executable: false, rent_epoch: 0 }
}

/// A stake account of `owner` with no balance and an auto-compound fee of `COMPOUND_FEE`, at the
/// treasury's current rewards factor so it holds no yield.
fn stake_with_compound_fee(svm: &LiteSVM, owner: &Address) -> Result<Account, String> {
    let treasury = svm.get_account(&ore_builder::STAKE_TREASURY).ok_or("no treasury")?;
    let rewards_factor = treasury.data.get(8..24).ok_or("no rewards factor")?;

    let head = [&[STAKE_DISCRIMINATOR, 0, 0, 0, 0, 0, 0, 0][..], owner.as_ref(), &0u64.to_le_bytes()].concat();
    let mut data = [head, COMPOUND_FEE.to_le_bytes().to_vec()].concat();
    data.resize(88, 0);
    data.extend_from_slice(rewards_factor);
    data.resize(STAKE_LEN, 0);

    let lamports = svm.minimum_balance_for_rent_exemption(STAKE_LEN);

    Ok(Account { lamports, data, owner: STAKE, executable: false, rent_epoch: 0 })
}

fn documents(wallets: &Wallets, amount: u64) -> Result<Documents, String> {
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "ore.com/stake.deposit@^1",
  "implementation": "ore.com/ore-stake-deposit@^1",
  "inputs": {{ "owner": "{}", "mint": "{MINT}", "amount": "{amount}" }},
  "options": {{ "verifyIntent": false }}
}}"#,
        wallets.owner.pubkey(),
    );

    Documents::compile(&[INTERFACE], &[IMPLEMENTATION], &intent, &wallets.fee_payer.pubkey())
}

fn u64_at(svm: &LiteSVM, address: &Address, offset: usize) -> Option<u64> {
    let account = svm.get_account(address)?;

    account.data.get(offset..).and_then(|bytes| bytes.first_chunk::<8>()).map(|bytes| u64::from_le_bytes(*bytes))
}

#[test]
fn a_new_owner_stakes_and_the_rent_payer_opens_its_accounts() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();

    let plan = prepare(&svm, &documents(&wallets, AMOUNT).unwrap()).unwrap();
    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    assert_eq!(u64_at(&svm, &associated_token_address(&owner), TOKEN_ACCOUNT_AMOUNT), Some(HELD - AMOUNT));
    assert_eq!(u64_at(&svm, &stake_address(&owner), STAKE_BALANCE), Some(AMOUNT));
    assert_eq!(svm.get_balance(&owner), Some(SOL));
}

#[test]
fn a_later_deposit_names_the_owner_as_its_payer() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();
    let first = prepare(&svm, &documents(&wallets, AMOUNT).unwrap()).unwrap();
    send(&mut svm, &first, &[&wallets.fee_payer, &wallets.owner]).unwrap();
    svm.expire_blockhash();

    let plan = prepare(&svm, &documents(&wallets, AMOUNT).unwrap()).unwrap();
    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    assert_eq!(u64_at(&svm, &stake_address(&owner), STAKE_BALANCE), Some(2 * AMOUNT));
    assert_eq!(svm.get_balance(&owner), Some(SOL));
}

#[test]
fn a_deposit_keeps_the_auto_compound_fee() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();
    svm.set_account(stake_address(&owner), stake_with_compound_fee(&svm, &owner).unwrap()).unwrap();

    let plan = prepare(&svm, &documents(&wallets, AMOUNT).unwrap()).unwrap();
    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    assert_eq!(u64_at(&svm, &stake_address(&owner), STAKE_COMPOUND_FEE), Some(COMPOUND_FEE));
    assert_eq!(u64_at(&svm, &stake_address(&owner), STAKE_BALANCE), Some(AMOUNT));
}

#[test]
fn a_deposit_above_the_owner_balance_is_refused() {
    let Setup { svm, wallets } = setup().unwrap();

    let result = prepare(&svm, &documents(&wallets, HELD + 1).unwrap());

    let refused = PlanError::Refused { code: INSUFFICIENT_ORE.code.into(), message: INSUFFICIENT_ORE.message.into() };
    assert_eq!(result.err(), Some(refused));
}
