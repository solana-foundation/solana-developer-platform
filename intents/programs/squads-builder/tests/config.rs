//! `squads.v4.executeConfig` with a sponsor that pays the fee and the rent and is no member, against
//! the mainnet Squads v4 program. Squads funds a larger multisig from the payer only when a new member
//! does not fit, so the builder names the rent payer only then.

mod common;

use anchor_v2_testing::{Keypair, Signer};
use sdp_intents_program_testing::{prepare, send as send_plan, Documents};
use sdp_intents_squads as squads;

use common::{debug, send, solana, spec, squad, Squad, SOL};

const DEFINITIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions/solana.org");
const TRANSACTION_INDEX: u64 = 1;
/// The threshold of a multisig follows its discriminator, its create key, and its config authority.
const THRESHOLD: usize = 8 + 32 + 32;
/// A multisig of two members: the fixed fields with the largest rent collector, then the members.
const TWO_MEMBER_MULTISIG_LEN: usize = 132 + 2 * 33;

fn definition(path: &str) -> Result<String, String> {
    std::fs::read_to_string(format!("{DEFINITIONS}/{path}.json")).map_err(debug)
}

/// The plan of `solana.org/multisig.{name}` by `squads.v4.{name}`, with `inputs` after the member,
/// the multisig, and the index. `fee_payer` pays the fee and the rent.
fn plan(squad: &Squad, name: &str, inputs: &str, fee_payer: &Keypair) -> Result<sdp_intents_planner::Plan, String> {
    let member = squad.members.first().ok_or("no member")?.pubkey();
    let intent = format!(
        r#"{{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/multisig.{name}@^1",
  "implementation": "solana.org/squads.v4.{name}@^1",
  "inputs": {{ "member": "{member}", "multisig": "{}", "transactionIndex": "{TRANSACTION_INDEX}"{inputs} }},
  "options": {{ "verifyIntent": false }}
}}"#,
        solana(&squad.multisig),
    );
    let interface = definition(&format!("interfaces/multisig/{name}"))?;
    let implementation = definition(&format!("implementations/squads/v4/{name}"))?;
    let documents = Documents::compile(&[&interface], &[&implementation], &intent, &fee_payer.pubkey())?;

    prepare(&squad.svm, &documents).map_err(|error| error.to_string())
}

/// The first member proposes the change in `inputs` and approves it, which meets the threshold.
fn approved(squad: &mut Squad, name: &str, inputs: &str) -> Result<(), String> {
    let member = squad.members.first().ok_or("no member")?.insecure_clone();
    let propose = plan(squad, name, inputs, &member)?;
    send_plan(&mut squad.svm, &propose, &[&member]).map_err(debug)?;
    squad.svm.expire_blockhash();

    let approve = squads::approve(&squad.multisig, TRANSACTION_INDEX, &spec(&member.pubkey()))?;

    send(&mut squad.svm, &member, &[approve], &[&member])
}

fn sponsor(squad: &mut Squad) -> Result<Keypair, String> {
    let sponsor = Keypair::new();
    squad.svm.airdrop(&sponsor.pubkey(), SOL).map_err(debug)?;

    Ok(sponsor)
}

#[test]
fn a_sponsor_pays_for_a_config_change_that_does_not_grow_the_multisig() {
    let mut squad = squad(2).unwrap();
    approved(&mut squad, "proposeThreshold", r#", "threshold": "2""#).unwrap();
    let sponsor = sponsor(&mut squad).unwrap();
    let member = squad.members[0].insecure_clone();

    let execute = plan(&squad, "executeConfig", "", &sponsor).unwrap();
    send_plan(&mut squad.svm, &execute, &[&sponsor, &member]).unwrap();

    let multisig = squad.svm.get_account(&solana(&squad.multisig)).unwrap();
    assert_eq!(multisig.data.len(), TWO_MEMBER_MULTISIG_LEN);
    assert_eq!(multisig.data.get(THRESHOLD..THRESHOLD + 2), Some(&2u16.to_le_bytes()[..]));
}

#[test]
fn a_sponsor_funds_the_growth_of_the_multisig_for_a_new_member() {
    let mut squad = squad(2).unwrap();
    let joining = Keypair::new().pubkey();
    approved(&mut squad, "proposeAddMember", &format!(r#", "newMember": "{joining}", "permissions": "2""#)).unwrap();
    let sponsor = sponsor(&mut squad).unwrap();
    let member = squad.members[0].insecure_clone();
    let member_lamports = squad.svm.get_balance(&member.pubkey());

    let execute = plan(&squad, "executeConfig", "", &sponsor).unwrap();
    send_plan(&mut squad.svm, &execute, &[&sponsor, &member]).unwrap();

    let multisig = squad.svm.get_account(&solana(&squad.multisig)).unwrap();
    assert!(multisig.data.len() > TWO_MEMBER_MULTISIG_LEN);
    assert!(multisig.data.windows(32).any(|window| window == joining.as_ref()));
    assert_eq!(squad.svm.get_balance(&member.pubkey()), member_lamports);
}
