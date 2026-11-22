use super::{
    flow::{Steps, ONLY_STEP},
    progress::*,
    *,
};
use crate::{
    requests::{
        intents::{ContinueRequest, StartRequest},
        plan::PlanRequest,
    },
    wallets::Execution,
};
use serde_json::{json, Value};
use std::time::{Duration, UNIX_EPOCH};

use solana_rpc_client::mock_sender::MocksMap;
use solana_rpc_client_api::request::RpcRequest;

/// A search starts after the slot that the cluster gives the step's signature. A `progress` that
/// claims an older slot, such as 0, cannot widen the search.
#[tokio::test]
async fn the_newest_landed_step_is_the_cluster_s_record_and_not_progress() {
    let signature = solana_signature::Signature::from([7; 64]).to_string();
    let status = json!({ "slot": 500, "confirmations": null, "err": null, "status": { "Ok": null }, "confirmationStatus": "confirmed" });
    let mocks: MocksMap =
        [(RpcRequest::GetSignatureStatuses, json!({ "context": { "slot": 600 }, "value": [status] }))]
            .into_iter()
            .collect();
    let service = crate::tests::service_with(mocks);
    let progress = Progress::read(Some(&json!({
        "v": VERSION,
        "request": PlanRequest::default(),
        "pins": [],
        "steps": { "request": {
            "planned": { "step": {}, "signatures": [signature] },
            "landed": { "signature": "forged", "slot": 0, "intents": [] },
        } },
    })))
    .unwrap();

    let outcomes = Outcomes::read(&service, &progress).await.unwrap();

    assert_eq!(outcomes.of("request"), Some(true));
    assert_eq!(outcomes.latest().map(Confirmed::slot), Some(500));
}

#[test]
fn writes_a_utc_time() {
    assert_eq!(iso_time(UNIX_EPOCH + Duration::from_secs(1_794_686_400)), "2026-11-14T20:00:00Z");
}

#[test]
fn the_only_step_of_a_request_is_named() {
    assert_eq!(Steps::Single.names(), vec![ONLY_STEP]);
}

#[test]
fn reads_typed_continuations_and_refuses_malformed_answers() {
    let body = |signatures: Value| {
        json!({ "progress": {
            "v": VERSION, "request": PlanRequest::default(), "pins": [] }, "signatures": signatures })
    };

    let read = |value| serde_json::from_value::<ContinueRequest>(value);
    assert_eq!(read(body(json!(["a", "b"]))).unwrap().signatures, ["a", "b"]);
    assert!(read(body(Value::Null)).unwrap().signatures.is_empty());
    assert!(read(body(json!(["a", 1]))).is_err());
    assert!(read(body(json!("a"))).is_err());

    let mut continuation = body(json!([]));
    continuation["built"] = json!({
        "kind": "instructions", "nullifierAccounts": ["account"],
        "instructions": [{ "programAddress": "program", "accounts": [], "data": "" }],
        "outputs": { "amount": "1" }
    });

    let built = read(continuation.clone()).unwrap().built.unwrap();
    assert_eq!(built.nullifier_accounts, ["account"]);
    assert!(matches!(built.answer, crate::requests::intents::BuildAnswer::Instructions { .. }));
    continuation["built"]["instructions"] = json!("invalid");
    assert!(read(continuation).is_err());
}

#[test]
fn lists_each_steps_state_and_says_when_the_last_step_ends_the_request() {
    let names = ["shield".to_owned(), "transfer".to_owned()];
    let at = |current| StepList { names: &names, current, through: current, stopped: false };
    let first = at(0);
    let last = at(1);

    assert_eq!(
        first.json(),
        json!([{ "name": "shield", "state": "current" }, { "name": "transfer", "state": "pending" }])
    );
    assert_eq!(first.then(), "continue");
    assert_eq!(last.then(), "done");
    assert_eq!(at(2).json()[1]["state"], "done");

    let stopped = StepList::stopped(&names, 1);
    assert_eq!(
        stopped.json(),
        json!([{ "name": "shield", "state": "done" }, { "name": "transfer", "state": "stopped" }])
    );
    assert_eq!(stopped.then(), "done");
}

/// A bunker's text is never the last call: the caller sends its signature back for the
/// transaction, even when that transaction ends the request.
#[test]
fn a_bunker_text_asks_the_caller_to_continue() {
    let names = ["1".to_owned()];
    let progress = Progress {
        v: VERSION,
        request: PlanRequest::default(),
        pins: Vec::new(),
        steps: BTreeMap::new(),
        stopping: false,
        stopped: None,
        signer: None,
        wallet: None,
        execution: Execution::Wallet,
        searched: BTreeMap::new(),
        outcome: None,
    };
    let list = StepList::new(&progress, &names, 0);
    let answered = answer(&progress, &list, sign(text_step(json!({ "text": "transfer" }), &names))).unwrap();

    assert_eq!(answered.pointer("/next/then"), Some(&json!("continue")));
    assert_eq!(answered.pointer("/next/steps/0/signs"), Some(&json!("text")));
    assert_eq!(list.then(), "done");
}

#[tokio::test]
async fn the_request_names_a_wallet_by_its_vault() {
    let body = json!({ "spec": "sdp-intents@1.0", "kind": "plan", "intents": [],
            "wallet": { "type": "bunker", "address": "vault" } });
    let request: StartRequest = serde_json::from_value(body.clone()).unwrap();
    assert_eq!(request.wallet, Some(crate::wallets::Wallet::Bunker { address: "vault".to_owned() }));
    assert_eq!(request.plan.value().unwrap(), json!({ "spec": "sdp-intents@1.0", "kind": "plan", "intents": [] }));
    let unknown = json!({ "spec": "sdp-intents@1.0", "kind": "plan", "intents": [], "wallet": { "type": "unknown", "address": "vault" } });
    assert!(serde_json::from_value::<StartRequest>(unknown).is_err());
    let legacy: StartRequest =
        serde_json::from_value(json!({ "spec": "sdp-intents@1.0", "kind": "plan", "intents": [],
            "signer": { "bunker": "owner" } }))
        .unwrap();
    let error = start(&crate::tests::service_with(Default::default()), legacy, false).await.unwrap_err();
    assert_eq!(error.code, "invalidRequest");
}

/// One transaction packs both steps, so both are current, and the request ends when it lands.
#[test]
fn a_transaction_that_packs_the_last_step_ends_the_request() {
    let names = ["upgrade".to_owned(), "idl".to_owned()];
    let planned = PlannedStep { step: json!({ "name": "upgrade" }), expires: None, signatures: Vec::new() };
    let mut progress = Progress {
        v: VERSION,
        request: PlanRequest::default(),
        pins: Vec::new(),
        steps: BTreeMap::new(),
        stopping: false,
        stopped: None,
        signer: None,
        wallet: None,
        execution: Execution::Wallet,
        searched: BTreeMap::new(),
        outcome: None,
    };
    names.iter().for_each(|name| progress.step(name).planned = Some(planned.clone()));
    let packed = StepList::new(&progress, &names, 0);

    assert_eq!(
        packed.json(),
        json!([{ "name": "upgrade", "state": "current" }, { "name": "idl", "state": "current" }])
    );
    assert_eq!(packed.then(), "done");

    record_signatures(&mut progress, &names, vec!["signature".to_owned()]);
    assert!(progress.steps.values().all(|record| record.planned.as_ref().unwrap().signatures == ["signature"]));

    progress.clear_planned("upgrade");
    assert!(progress.steps.values().all(|record| record.planned.is_none()));
}

fn pin(kind: IndexKind, id: &str, tier: u8) -> Pin {
    Pin { kind, id: id.to_owned(), tier, deprecation: None }
}

#[test]
fn refuses_a_step_implementation_above_the_flows_tier() {
    let request =
        [pin(IndexKind::Interface, "o/token.transfer@1.0.0", 0), pin(IndexKind::Implementation, "o/flow@1.0.0", 2)];
    let within =
        [pin(IndexKind::Interface, "o/private.shield@1.0.0", 0), pin(IndexKind::Implementation, "o/shield@1.0.0", 2)];
    let above = [pin(IndexKind::Implementation, "o/shield@1.1.0", 3)];

    assert!(check_step_tiers(&request, &within).is_ok());
    assert_eq!(check_step_tiers(&request, &above).unwrap_err().code, "stepTier");
}
