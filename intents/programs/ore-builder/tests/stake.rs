//! The planner against ore-builder in LiteSVM, over the ORE Stake mainnet program and its treasury
//! and vesting accounts at one slot: a first deposit and a later one, a deposit that keeps the
//! auto-compound fee, and a refusal. Each plan is sent, signed by the owner, with another wallet as the fee payer.

mod common;

use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::Signer;
use solana_account::Account;
use solana_address::Address;

use common::{debug, refused, Setup, Wallets, SOL};
use ore_builder::refusals::INSUFFICIENT_ORE;
use sdp_intents_program_testing::{prepare, send, spl_token_account, Documents};

const STAKE: Address = Address::from_str_const("stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH");
const MINT: Address = Address::from_str_const("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

const FIXTURE_ACCOUNTS: &str = include_str!("../fixtures/stake-accounts.json");
const INTERFACE: &str = include_str!("../../../definitions/ore.com/interfaces/stake/deposit.json");
const IMPLEMENTATION: &str = include_str!("../../../definitions/ore.com/implementations/ore/stake/deposit.json");

const HELD: u64 = 50_000_000_000;
const AMOUNT: u64 = 20_000_000_000;
const COMPOUND_FEE: u64 = 7_000;
/// The rent-exempt minimum of an account with no data.
const PREFUNDED_LAMPORTS: u64 = 890_880;

const STAKE_DISCRIMINATOR: u8 = 108;
const STAKE_LEN: usize = 120;
const STAKE_BALANCE: usize = 40;
const STAKE_COMPOUND_FEE: usize = 48;
const TOKEN_ACCOUNT_AMOUNT: usize = 64;

/// An owner who holds `HELD` ORE in its associated token account. The fixture's clock is after the
/// last vest of ORE Stake.
fn setup() -> Result<Setup, String> {
    let mut setup = common::setup(STAKE, "stake.so", FIXTURE_ACCOUNTS)?;
    let owner = setup.wallets.owner.pubkey();
    let token_account = spl_token_account(&MINT, &owner, HELD);
    setup.svm.set_account(associated_token_address(&owner), token_account).map_err(debug)?;

    Ok(setup)
}

fn associated_token_address(owner: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), MINT.as_ref()], &ASSOCIATED_TOKEN).0
}

fn stake_address(owner: &Address) -> Address {
    Address::find_program_address(&[b"stake", owner.as_ref()], &STAKE).0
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
  "implementation": "ore.com/ore.stake.deposit@^1",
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

/// Anyone can send lamports to an owner's stake address before ORE Stake creates it. The stake is
/// still not created, so the first deposit opens it, funded by the rent payer.
#[test]
fn a_new_owner_stakes_when_its_stake_address_holds_only_lamports() {
    let Setup { mut svm, wallets } = setup().unwrap();
    let owner = wallets.owner.pubkey();
    svm.airdrop(&stake_address(&owner), PREFUNDED_LAMPORTS).unwrap();

    let plan = prepare(&svm, &documents(&wallets, AMOUNT).unwrap()).unwrap();
    send(&mut svm, &plan, &[&wallets.fee_payer, &wallets.owner]).unwrap();

    assert_eq!(u64_at(&svm, &stake_address(&owner), STAKE_BALANCE), Some(AMOUNT));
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

    assert_eq!(result.err(), refused(INSUFFICIENT_ORE));
}
