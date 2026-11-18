//! Squads config transactions: a member proposes a new member with a static recipe, then approves
//! and executes the change through the builder, whose output is the change in words.

use anchor_v2_testing::Signer;
use sdp_intents_squads::{EXECUTE, INITIATE, VOTE};

use super::*;
use crate::svm::send_plan;

/// The config intent `interface` at the next index, with `inputs` after the member, the multisig, and
/// the index.
fn config_plan(
    setup: &Setup,
    interface: &str,
    implementation: &str,
    inputs: &str,
    fee_payer: &Address,
) -> Result<Plan, Failure> {
    let read = |path: String| std::fs::read_to_string(path).map_err(|error| failure(error.to_string()));
    let interface_text = read(format!("{DEFINITIONS}/interfaces/{interface}/1.0.0.json"))?;
    let implementation_text = read(format!("{DEFINITIONS}/implementations/{implementation}/1.0.0.json"))?;
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/{interface}@^1",
  "implementation": "solana.org/{implementation}@^1",
  "inputs": {{ "member": "{}", "multisig": "{}", "transactionIndex": "{NEXT_INDEX}"{inputs} }}
}}"#,
        setup.voter, setup.multisig,
    );
    let documents = compile(&setup.organization, &interface_text, &implementation_text, &intent, fee_payer)?;

    sdp_intents_program_testing::prepare(&setup.svm, &documents).map_err(|error| failure(error.to_string()))
}

#[test]
fn a_member_adds_a_member_through_a_config_transaction() {
    let (mut setup, member) = keypair_setup(INITIATE | VOTE | EXECUTE).unwrap();
    let joining = Address::new_unique();
    let fee_payer = member.pubkey();

    let inputs = format!(r#", "newMember": "{joining}", "permissions": 2"#);
    let propose =
        config_plan(&setup, "multisig.proposeAddMember", "squads-v4-propose-add-member", &inputs, &fee_payer).unwrap();
    send_plan(&mut setup.svm, &propose, &[&member]).unwrap();

    let approve = config_plan(&setup, "multisig.approveConfig", "squads-v4-approve-config", "", &fee_payer).unwrap();
    let change = format!(
        "approve Squads config transaction 2 of {} as {}: add {joining} with permissions vote",
        setup.multisig,
        member.pubkey()
    );
    assert!(approve.message.contains(&change), "{}", approve.message);
    send_plan(&mut setup.svm, &approve, &[&member]).unwrap();

    let execute = config_plan(&setup, "multisig.executeConfig", "squads-v4-execute-config", "", &fee_payer).unwrap();
    send_plan(&mut setup.svm, &execute, &[&member]).unwrap();

    let multisig = setup.svm.get_account(&setup.multisig).unwrap();
    assert!(multisig.data.windows(32).any(|window| window == joining.as_ref()));
}
