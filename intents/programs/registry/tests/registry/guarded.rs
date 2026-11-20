//! Plans with the default onchain checks: `verify_intent` and the Lighthouse assertions, against
//! the Lighthouse program of mainnet.

use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use registry::RegistryError;
use sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM;
use sdp_intents_planner::{Plan, VerifyError};
use sdp_intents_program_testing::{definitions, prepare, prepare_intents, verify};

use crate::intents::{publish_transfer, spec_address, Published};
use crate::svm::{failure, funded, send_plan, svm, units_consumed, Failure, SOL};
use crate::token::{associated_token_account, set_mint, set_token_account, token_amount};

const TEST_BUILDER_TRANSFER: &str = include_str!("../../../test-builder/fixtures/test-builder-transfer.json");

struct Setup {
    svm: LiteSVM,
    published: Published,
    fee_payer: Keypair,
    from: Keypair,
    to: Keypair,
}

fn setup(implementation: &'static str) -> Result<Setup, Failure> {
    let mut svm = svm()?;
    let published = publish_transfer(&mut svm, implementation, true)?;
    let fee_payer = funded(&mut svm, SOL)?;
    let from = funded(&mut svm, 10 * SOL)?;

    Ok(Setup { svm, published, fee_payer, from, to: Keypair::new() })
}

/// A transfer with no options, so both onchain checks are on.
fn intent(setup: &Setup, implementation: &str, mint: &Address, amount: u64) -> String {
    let memo = if mint == &Address::default() { "" } else { r#", "memo": null"# };

    format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/token.transfer@^1",
  "implementation": "solana.org/{implementation}@^1",
  "inputs": {{ "from": "{}", "to": "{}", "mint": "{mint}", "amount": "{amount}"{memo} }}
}}"#,
        setup.from.pubkey(),
        setup.to.pubkey(),
    )
}

fn plan(
    setup: &Setup,
    implementation: &str,
    mint: &Address,
    amount: u64,
    fee_payer: &Address,
) -> Result<Plan, Failure> {
    let documents = setup.published.compile(&intent(setup, implementation, mint, amount), fee_payer)?;

    prepare(&setup.svm, &documents).map_err(|error| failure(format!("{error}")))
}

fn lighthouse_count(plan: &Plan) -> usize {
    plan.transaction.instructions.iter().filter(|instruction| instruction.program == LIGHTHOUSE_PROGRAM).count()
}

fn lamports(svm: &LiteSVM, address: &Address) -> Option<u64> {
    svm.get_account(address).map(|account| account.lamports)
}

/// The sender's and the recipient's lamports are the guarded values: a snapshot and an assertion
/// for each, the frame of the signing sender, and the close. The sender's transfer funds the new recipient, so the message states
/// no rent.
#[test]
fn verifies_a_sol_transfer_with_the_default_checks() {
    let mut setup = setup(definitions::SYSTEM_TRANSFER).unwrap();
    let plan = plan(&setup, "system.token.transfer", &Address::default(), 2 * SOL, &setup.fee_payer.pubkey()).unwrap();

    assert_eq!(lighthouse_count(&plan), 6);
    assert!(plan.message.ends_with(" | checked onchain: instructions and guarantees"), "{}", plan.message);

    let sent = send_plan(&mut setup.svm, &plan, &[&setup.fee_payer, &setup.from]).unwrap();
    let units = units_consumed(&sent.logs, &registry::ID).unwrap();
    println!("verify_intent with assertions, system.token.transfer: {units} CU, the plan {} CU", plan.units_consumed);

    assert_eq!(lamports(&setup.svm, &setup.to.pubkey()), Some(2 * SOL));
}

/// The sender pays the fee and the rent, so its lamports may fall by the rent cap, and its token
/// account by the amount.
#[test]
fn verifies_a_token_transfer_that_its_sender_pays_for() {
    let mut setup = setup(definitions::SPL_TOKEN_TRANSFER).unwrap();
    let mint = Keypair::new().pubkey();
    let source = associated_token_account(&setup.from.pubkey(), &mint);
    set_mint(&mut setup.svm, &mint, 6).unwrap();
    set_token_account(&mut setup.svm, &source, &mint, &setup.from.pubkey(), 500_000_000).unwrap();

    let plan = plan(&setup, "splToken.transfer", &mint, 100_000_000, &setup.from.pubkey()).unwrap();

    let rent = setup.svm.minimum_balance_for_rent_exemption(165);
    // Rule 3 adds the sender's token account: its owner, delegate, and close authority. The inflow
    // adds an assertion on the recipient's new token account, and the signing sender a frame.
    assert_eq!(lighthouse_count(&plan), 10);
    let rent_sol = format!("0.{rent:09}");
    let rent_sol = rent_sol.trim_end_matches('0');
    assert!(plan.message.ends_with(&format!(" | rent up to {rent_sol} SOL")), "{}", plan.message);
    assert_eq!(verify(&setup.svm, &plan.transaction).unwrap().message, plan.message);

    let sent = send_plan(&mut setup.svm, &plan, &[&setup.from]).unwrap();
    let units = units_consumed(&sent.logs, &registry::ID).unwrap();
    println!("verify_intent with assertions, splToken.transfer: {units} CU, the plan {} CU", plan.units_consumed);

    let destination = associated_token_account(&setup.to.pubkey(), &mint);
    assert_eq!(token_amount(&setup.svm, &destination), Some(100_000_000));
}

/// An instruction outside the span writes the recipient, which the span names readonly for its
/// token account. The span can then write the recipient too, so `verify_intent` guards it, and the
/// plan, which guards less, fails (F1).
#[test]
fn guards_an_account_that_an_instruction_outside_the_span_makes_writable() {
    let mut setup = setup(definitions::SPL_TOKEN_TRANSFER).unwrap();
    let mint = Keypair::new().pubkey();
    let source = associated_token_account(&setup.from.pubkey(), &mint);
    set_mint(&mut setup.svm, &mint, 6).unwrap();
    set_token_account(&mut setup.svm, &source, &mint, &setup.from.pubkey(), 500_000_000).unwrap();
    setup.svm.airdrop(&setup.to.pubkey(), SOL).unwrap();
    let plan = plan(&setup, "splToken.transfer", &mint, 100_000_000, &setup.from.pubkey()).unwrap();

    let to_recipient = crate::intents::system_transfer(&setup.from.pubkey(), &setup.to.pubkey(), 1);
    let written = crate::intents::around(&plan, to_recipient.clone(), to_recipient);
    let failed = send_plan(&mut setup.svm, &written, &[&setup.from]).unwrap_err();

    assert!(failed.is(RegistryError::WrongGuardedAccounts), "{failed}");
}

/// The plan states the canonical bump of each ATA. Any other bump derives no address onchain, so
/// `verify_intent` refuses the plan, and the signer's verifier refuses it too.
#[test]
fn refuses_a_bump_that_is_not_canonical() {
    let mut setup = setup(definitions::SPL_TOKEN_TRANSFER).unwrap();
    let mint = Keypair::new().pubkey();
    let source = associated_token_account(&setup.from.pubkey(), &mint);
    set_mint(&mut setup.svm, &mint, 6).unwrap();
    set_token_account(&mut setup.svm, &source, &mint, &setup.from.pubkey(), 500_000_000).unwrap();
    let plan = plan(&setup, "splToken.transfer", &mint, 100_000_000, &setup.from.pubkey()).unwrap();
    let verify_position = plan.intents[0].verify.unwrap();
    // The layout is 20 bytes, and the empty flow context and the empty witnesses 4 each. Before them are the
    // empty builder bumps, 4 bytes, then the two bumps.
    let first_bump = plan.transaction.instructions[verify_position].data.len() - 4 - 4 - 20 - 4 - 2;

    for offset in [0, 1] {
        for change in [1u8, 255] {
            let mut wrong = plan.clone();
            let bump = &mut wrong.transaction.instructions[verify_position].data[first_bump + offset];
            *bump = bump.wrapping_add(change);

            assert!(matches!(verify(&setup.svm, &wrong.transaction), Err(VerifyError::NonCanonicalBump(_))));
            let failed = send_plan(&mut setup.svm, &wrong, &[&setup.from]).unwrap_err();
            assert!(failed.is(RegistryError::RecipeRefused), "{failed}");
        }
    }

    send_plan(&mut setup.svm, &plan, &[&setup.from]).unwrap();
}

#[test]
fn verifies_a_builder_transfer_with_the_default_checks() {
    let mut setup = setup(TEST_BUILDER_TRANSFER).unwrap();
    let plan = plan(&setup, "test-builder-transfer", &Address::default(), 2 * SOL, &setup.fee_payer.pubkey()).unwrap();
    assert_eq!(verify(&setup.svm, &plan.transaction).unwrap().message, plan.message);

    send_plan(&mut setup.svm, &plan, &[&setup.fee_payer, &setup.from]).unwrap();

    assert_eq!(lamports(&setup.svm, &setup.to.pubkey()), Some(2 * SOL));
}

/// The builder consumes the bumps that `verify_intent` passes, in order. The test builder derives no
/// address, so a stated bump is left over, and the builder fails the transaction.
#[test]
fn a_builder_refuses_a_bump_that_it_does_not_use() {
    const WRONG_BUMPS: u32 = 0x5d1b_0007;
    let mut setup = setup(TEST_BUILDER_TRANSFER).unwrap();
    let plan = plan(&setup, "test-builder-transfer", &Address::default(), 2 * SOL, &setup.fee_payer.pubkey()).unwrap();
    let verify_position = plan.intents[0].verify.unwrap();

    let mut extra = plan.clone();
    let data = &mut extra.transaction.instructions[verify_position].data;
    // The empty builder bumps, a 4-byte length, come before the layout, the empty flow context, and the empty witnesses.
    let builder_bumps = data.len() - 4 - 4 - 20 - 4;
    let layout = data.split_off(builder_bumps + 4);
    data.truncate(builder_bumps);
    data.extend([&1u32.to_le_bytes()[..], &[255], &layout].concat());

    let failed = send_plan(&mut setup.svm, &extra, &[&setup.fee_payer, &setup.from]).unwrap_err();
    assert_eq!(failed.custom_code(), Some(WRONG_BUMPS), "{failed}");

    send_plan(&mut setup.svm, &plan, &[&setup.fee_payer, &setup.from]).unwrap();
}

/// Each segment snapshots and asserts its own transfer, with its own memory.
#[test]
fn verifies_a_plan_of_two_guarded_intents() {
    let mut setup = setup(definitions::SYSTEM_TRANSFER).unwrap();
    let fee_payer = setup.fee_payer.pubkey();
    let first = setup.published.compile(&intent(&setup, "system.token.transfer", &Address::default(), SOL), &fee_payer);
    let second =
        setup.published.compile(&intent(&setup, "system.token.transfer", &Address::default(), 2 * SOL), &fee_payer);

    let plan = prepare_intents(&setup.svm, &[&first.unwrap(), &second.unwrap()]).unwrap();
    assert_eq!(lighthouse_count(&plan), 12);

    send_plan(&mut setup.svm, &plan, &[&setup.fee_payer, &setup.from]).unwrap();

    assert_eq!(lamports(&setup.svm, &setup.to.pubkey()), Some(3 * SOL));
}

/// A looser bound, assertions out of order, and a dropped snapshot each differ from what
/// `verify_intent` builds. A dropped assertion makes the segment end past the transaction.
#[test]
fn refuses_assertions_that_differ_from_the_postconditions() {
    let mut setup = setup(definitions::SYSTEM_TRANSFER).unwrap();
    let plan = plan(&setup, "system.token.transfer", &Address::default(), 2 * SOL, &setup.fee_payer.pubkey()).unwrap();
    let signers = [&setup.fee_payer, &setup.from];
    let span = plan.intents[0].span.clone();

    let mut looser = plan.clone();
    let bound = &mut looser.transaction.instructions[span.end].data;
    let at = bound.len() - 17;
    bound[at..at + 16].copy_from_slice(&(-10 * i128::from(SOL)).to_le_bytes());
    let failed = send_plan(&mut setup.svm, &looser, &signers).unwrap_err();
    assert!(failed.is(RegistryError::WrongAssertions), "{failed}");

    let mut reordered = plan.clone();
    reordered.transaction.instructions.swap(span.end, span.end + 1);
    let failed = send_plan(&mut setup.svm, &reordered, &signers).unwrap_err();
    assert!(failed.is(RegistryError::WrongAssertions), "{failed}");

    let mut unchecked = plan.clone();
    unchecked.transaction.instructions.remove(span.end);
    let failed = send_plan(&mut setup.svm, &unchecked, &signers).unwrap_err();
    assert!(failed.is(RegistryError::SpanPastEnd), "{failed}");

    // The built instructions move one place, so a Lighthouse snapshot sits in the built span, which
    // could rewrite the memory that the assertions compare against.
    let mut unsnapshot = plan.clone();
    unsnapshot.transaction.instructions.remove(span.start - 1);
    let failed = send_plan(&mut setup.svm, &unsnapshot, &signers).unwrap_err();
    assert!(failed.is(RegistryError::GuardMemoryInSpan), "{failed}");

    assert!(setup.svm.get_account(&setup.to.pubkey()).is_none());
}

/// The guarded accounts at the end of `verify_intent` must be the accounts that the span can
/// change.
#[test]
fn refuses_guarded_accounts_that_the_span_does_not_change() {
    let mut setup = setup(definitions::SYSTEM_TRANSFER).unwrap();
    let mut plan =
        plan(&setup, "system.token.transfer", &Address::default(), 2 * SOL, &setup.fee_payer.pubkey()).unwrap();
    let verify = plan.intents[0].verify.unwrap();

    plan.transaction.instructions[verify].accounts.last_mut().unwrap().address = spec_address(&Keypair::new().pubkey());
    let failed = send_plan(&mut setup.svm, &plan, &[&setup.fee_payer, &setup.from]).unwrap_err();

    assert!(failed.is(RegistryError::WrongGuardedAccounts), "{failed}");
}

/// With `verify_intent` off, nothing checks the built instructions, and the lamport assertion
/// stops a transfer of more than the intent's amount.
#[test]
fn the_assertions_stop_a_larger_transfer_without_verify_intent() {
    let mut setup = setup(definitions::SYSTEM_TRANSFER).unwrap();
    let text = intent(&setup, "system.token.transfer", &Address::default(), 2 * SOL).replace(
        r#""amount": "2000000000" }"#,
        r#""amount": "2000000000" },
  "options": { "verifyIntent": false }"#,
    );
    let documents = setup.published.compile(&text, &setup.fee_payer.pubkey()).unwrap();
    let plan = prepare(&setup.svm, &documents).unwrap();
    let span = plan.intents[0].span.clone();
    assert_eq!(plan.intents[0].verify, None);

    let mut larger = plan.clone();
    larger.transaction.instructions[span.start].data[4..12].copy_from_slice(&(3 * SOL).to_le_bytes());
    let failed = send_plan(&mut setup.svm, &larger, &[&setup.fee_payer, &setup.from]).unwrap_err();

    assert!(failed.to_string().contains("Program L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95 failed"), "{failed}");
    assert!(setup.svm.get_account(&setup.to.pubkey()).is_none());
}
