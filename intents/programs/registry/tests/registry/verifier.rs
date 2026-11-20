//! The client's verifier on plans that the planner builds: it renders the message from the
//! transaction and the registry, and lists the instructions that no segment holds. The layout that
//! it reads is one that `verify_intent` refuses to lie about.

use anchor_lang::Address;
use anchor_v2_testing::litesvm::LiteSVM;
use anchor_v2_testing::{Keypair, Signer};
use registry::RegistryError;
use sdp_intents_planner::{Plan, VerifyError};
use sdp_intents_program_testing::{definitions, prepare_intents, verify};

use crate::intents::{publish_transfer, spec_address, system_transfer, Published};
use crate::svm::{failure, funded, send_plan, svm, Failure, SOL};

struct Setup {
    svm: LiteSVM,
    published: Published,
    fee_payer: Keypair,
    from: Keypair,
    to: Keypair,
}

fn setup() -> Result<Setup, Failure> {
    let mut svm = svm()?;
    let published = publish_transfer(&mut svm, definitions::SYSTEM_TRANSFER, true)?;
    let fee_payer = funded(&mut svm, SOL)?;
    let from = funded(&mut svm, 10 * SOL)?;

    Ok(Setup { svm, published, fee_payer, from, to: Keypair::new() })
}

fn intent(setup: &Setup, amount: u64, options: &str) -> String {
    format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/token.transfer@^1",
  "implementation": "solana.org/system.token.transfer@^1",
  "inputs": {{ "from": "{}", "to": "{}", "mint": "11111111111111111111111111111111", "amount": "{amount}" }},
  "options": {options}
}}"#,
        setup.from.pubkey(),
        setup.to.pubkey(),
    )
}

fn plan(setup: &Setup, intents: &[(u64, &str)]) -> Result<Plan, Failure> {
    let fee_payer = setup.fee_payer.pubkey();
    let documents = intents
        .iter()
        .map(|(amount, options)| setup.published.compile(&intent(setup, *amount, options), &fee_payer))
        .collect::<Result<Vec<_>, _>>()?;

    prepare_intents(&setup.svm, &documents.iter().collect::<Vec<_>>()).map_err(|error| failure(format!("{error}")))
}

#[test]
fn renders_the_message_of_a_plan_of_two_intents() {
    let setup = setup().unwrap();
    let plan = plan(&setup, &[(SOL, "{}"), (2 * SOL, "{}")]).unwrap();

    let verified = verify(&setup.svm, &plan.transaction).unwrap();

    assert_eq!(verified.message, plan.message);
    let verified_spans: Vec<_> = verified.intents.iter().map(|intent| intent.built.clone()).collect();
    let planned_spans: Vec<_> = plan.intents.iter().map(|intent| intent.span.clone()).collect();
    assert_eq!(verified_spans, planned_spans);
    // Each SOL transfer's segment: `verify_intent`, two snapshots, the transfer, two checks, the
    // signing sender's frame, and the close.
    assert_eq!(verified.intents.iter().map(|intent| intent.verify).collect::<Vec<_>>(), [0, 8]);
    assert_eq!(verified.intents.last().map(|intent| intent.segment.end), Some(plan.transaction.instructions.len()));
    assert!(verified.unverified.is_empty());
}

/// An instruction that no segment holds is listed, and the message stays the same.
#[test]
fn lists_an_instruction_outside_every_segment() {
    let setup = setup().unwrap();
    let mut plan = plan(&setup, &[(SOL, "{}")]).unwrap();
    plan.transaction.instructions.push(system_transfer(&setup.fee_payer.pubkey(), &setup.from.pubkey(), 1));

    let verified = verify(&setup.svm, &plan.transaction).unwrap();

    assert_eq!(verified.message, plan.message);
    assert_eq!(verified.unverified, [plan.transaction.instructions.len() - 1]);
}

/// An intent with `verifyIntent` off proves nothing, so its part of the message is missing and its
/// instructions are listed.
#[test]
fn an_intent_without_verify_intent_is_not_in_the_message() {
    let setup = setup().unwrap();
    let plan = plan(&setup, &[(SOL, "{}"), (2 * SOL, r#"{ "verifyIntent": false }"#)]).unwrap();

    let verified = verify(&setup.svm, &plan.transaction).unwrap();

    assert_ne!(verified.message, plan.message);
    assert_eq!(verified.message.matches(" || ").count(), 2);
    assert_eq!(verified.unverified, (8..plan.transaction.instructions.len()).collect::<Vec<_>>());
}

/// The documents come from the registry's version accounts, so an account in their place that is
/// not one fails.
#[test]
fn refuses_documents_outside_the_registry() {
    let setup = setup().unwrap();
    let mut plan = plan(&setup, &[(SOL, "{}")]).unwrap();
    let verify_position = plan.intents[0].verify.unwrap();
    plan.transaction.instructions[verify_position].accounts[5].address = spec_address(&setup.from.pubkey());

    let refused = verify(&setup.svm, &plan.transaction);

    assert!(matches!(refused, Err(VerifyError::NotAVersion(_))), "{refused:?}");
}

/// The verifier reads the counts of the layout and the outputs, so `verify_intent` refuses ones that
/// differ from what it derives.
#[test]
fn verify_intent_refuses_a_layout_or_outputs_that_lie() {
    let mut setup = setup().unwrap();
    let plan = plan(&setup, &[(SOL, "{}")]).unwrap();
    let signers = [&setup.fee_payer, &setup.from];
    let verify_position = plan.intents[0].verify.unwrap();

    let mut longer = plan.clone();
    let data = &mut longer.transaction.instructions[verify_position].data;
    let built = data.len() - 18;
    data[built] += 1;
    let failed = send_plan(&mut setup.svm, &longer, &signers).unwrap_err();
    assert!(failed.is(RegistryError::WrongSegmentLayout), "{failed}");

    let mut other_outputs = plan.clone();
    let data = &mut other_outputs.transaction.instructions[verify_position].data;
    // The SOL transfer's implementation has no program address and no builder, so both bump vectors are
    // empty: 4 bytes each before the 20-byte layout, the 4-byte empty flow context, and the 4-byte
    // empty witnesses.
    let bumps = data.len() - 4 - 20 - 4 - 4 - 4;
    let outputs = bumps - 4;
    let rest = data.split_off(bumps);
    data.truncate(outputs);
    data.extend([&32u32.to_le_bytes()[..], &[7; 32], &rest].concat());
    let failed = send_plan(&mut setup.svm, &other_outputs, &signers).unwrap_err();
    assert!(failed.is(RegistryError::WrongOutputs), "{failed}");

    send_plan(&mut setup.svm, &plan, &signers).unwrap();
}

/// The fee payer of every `verify_intent` must be the transaction's.
#[test]
fn refuses_a_transaction_that_another_fee_payer_pays() {
    let setup = setup().unwrap();
    let plan = plan(&setup, &[(SOL, "{}")]).unwrap();
    let mut paid_by_another = plan.transaction.clone();
    paid_by_another.fee_payer = spec_address(&Address::new_unique());

    let refused = verify(&setup.svm, &paid_by_another);

    assert!(matches!(refused, Err(VerifyError::WrongFeePayer(_))), "{refused:?}");
}

/// The message shows the expiry that the layout states, and `verify_intent` refuses to run after it.
#[test]
fn verify_intent_refuses_an_expired_intent() {
    let mut setup = setup().unwrap();
    let plan = plan(&setup, &[(SOL, "{}")]).unwrap();
    let signers = [&setup.fee_payer, &setup.from];
    let data = &plan.transaction.instructions[plan.intents[0].verify.unwrap()].data;
    let expires_at = u64::from_le_bytes(data[data.len() - 16..data.len() - 8].try_into().unwrap());
    assert!(plan.message.contains(&format!(" | expires {} | ", sdp_intents_planner::utc_time(expires_at))));

    let clock: Address = "SysvarC1ock11111111111111111111111111111111".parse().unwrap();
    let mut account = setup.svm.get_account(&clock).unwrap();
    account.data[32..40].copy_from_slice(&i64::try_from(expires_at + 1).unwrap().to_le_bytes());
    setup.svm.set_account(clock, account).unwrap();

    let failed = send_plan(&mut setup.svm, &plan, &signers).unwrap_err();
    assert!(failed.is(RegistryError::IntentExpired), "{failed}");
}

/// A flow's step names the flow in its message, and `verify_intent` refuses the step when its
/// flow context names a step that the flow does not have, or a flow that is not approved (F7).
#[test]
fn verify_intent_checks_a_step_against_its_flow() {
    let mut setup = setup().unwrap();
    let organization = &setup.published.organization;
    let interface_index = setup.published.accounts.interface_index;
    let flow_index = organization.create_implementation(&mut setup.svm, "flow-transfer", &interface_index).unwrap();
    let (catalog, flow) = crate::flows::flow_catalog(organization, "1.0.0", false).unwrap();
    organization.publish(&mut setup.svm, "flow-transfer", &flow, Some(interface_index)).unwrap();

    let flow_text =
        intent(&setup, SOL, "{}").replace("solana.org/system.token.transfer@^1", "solana.org/flow-transfer@^1");
    let flow_intent = catalog.compile_intent(&flow_text).unwrap().bytes;
    let step = setup.published.compile(&intent(&setup, SOL, "{}"), &setup.fee_payer.pubkey()).unwrap();
    let context = sdp_intents_planner::FlowStep {
        interface: &step.interface,
        implementation: &flow,
        intent: &flow_intent,
        step: 0,
        recovery: false,
    };
    let unapproved = sdp_intents_program_testing::prepare_flow_step(&setup.svm, &step, context).unwrap_err();
    assert!(format!("{unapproved:?}").contains("Custom(6016)"), "{unapproved:?}");

    let version = crate::fixture::DocumentTarget::of(&flow).unwrap().version;
    organization.approve(&mut setup.svm, &organization.approval(&interface_index, &flow_index), &version).unwrap();
    let plan = sdp_intents_program_testing::prepare_flow_step(&setup.svm, &step, context).unwrap();
    assert!(plan.message.starts_with("step 1 of 1: transfer 1 SOL from "), "{}", plan.message);
    assert!(plan.message.contains(" || flow solana.org/flow-transfer@1.0.0: transfer 1 of "), "{}", plan.message);
    assert!(plan.message.contains(" | 1 approval || intents on "), "{}", plan.message);
    let known = [flow_intent.as_slice()];
    let verified = sdp_intents_program_testing::verify_known(&setup.svm, &plan.transaction, &known).unwrap();
    assert_eq!(verified.message, plan.message);

    // `check_intent` takes no flow context, so a bunker cannot run a flow step. Before the refusal,
    // the call placed the guarded accounts one slot off, and the registry refused it after the
    // owner signed.
    use sdp_intents_check_call::check_call::{CheckCall, CheckInstruction};
    let refused = CheckCall::from_plan(&plan, CheckInstruction::CheckIntentDigest, &[]).unwrap_err();
    assert!(refused.contains("flow"), "{refused}");

    let signers = [&setup.fee_payer, &setup.from];
    let mut another_step = plan.clone();
    let data = &mut another_step.transaction.instructions[plan.intents[0].verify.unwrap()].data;
    let step_position = data.len() - 4 - flow_intent.len() - 1;
    data[step_position] = 1;
    let failed = send_plan(&mut setup.svm, &another_step, &signers).unwrap_err();
    assert!(failed.is(RegistryError::NotTheFlowStep), "{failed}");

    send_plan(&mut setup.svm, &plan, &signers).unwrap();
}
