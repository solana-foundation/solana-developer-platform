use super::progress::{Progress, VERSION};
use super::{advance, deprecation_warnings, pins, Advance, Built};
use crate::{
    requests::intents::{BuiltRequest, ContinueRequest, StartRequest},
    Service, ServiceError,
};
use sdp_intents_client::remote;
use serde_json::Value;
use std::collections::BTreeMap;

/// With `tamper`, the first step's transaction differs from its plan, as `planning::prepare` says.
pub(crate) async fn start(service: &Service, body: StartRequest, tamper: bool) -> Result<Value, ServiceError> {
    let StartRequest { mut plan, wallet, execution } = body;
    if plan.extra.contains_key("signer") {
        return Err(ServiceError::invalid_request("use wallet: { address: <vault address>, type: bunker }"));
    }

    let signer = crate::wallets::resolve(service, wallet.as_ref(), execution, &mut plan).await?;
    let request = plan;

    crate::planning::check_request(service, &request).await?;

    let unpinned = Progress {
        v: VERSION,
        request,
        pins: Vec::new(),
        steps: BTreeMap::new(),
        stopping: false,
        stopped: None,
        signer,
        wallet,
        execution,
        searched: BTreeMap::new(),
        outcome: None,
    };
    let pinned = pins(service, &unpinned).await?;
    let warnings = deprecation_warnings(service, &pinned).await?;
    let pins = pinned.into_iter().map(|pin| pin.id).collect();

    let mut answered = advance(
        service,
        Progress { pins, ..unpinned },
        Advance { signatures: Vec::new(), built: None, tamper, stop: false },
    )
    .await?;
    if let Some(answered) = answered.as_object_mut() {
        answered.insert("warnings".to_owned(), Value::from(warnings));
    }

    Ok(answered)
}

pub(crate) async fn resume(service: &Service, body: ContinueRequest, tamper: bool) -> Result<Value, ServiceError> {
    let ContinueRequest { mut progress, signatures, built, stop } = body;
    progress.validate()?;
    progress.signer =
        crate::wallets::resolve(service, progress.wallet.as_ref(), progress.execution, &mut progress.request).await?;
    let built = match built {
        Some(built) => Some(Built::read(service, built).await?),
        None => None,
    };

    advance(service, progress, Advance { signatures, built, tamper, stop }).await
}

impl Built {
    pub(super) async fn read(service: &Service, built: BuiltRequest) -> Result<Self, ServiceError> {
        let answer = remote::read_answer(&serde_json::to_value(built.answer)?)?;
        let tables = crate::planning::lookup_tables(&service.chain, &answer.lookup_tables()).await?;

        Ok(Self { answer: answer.read(&tables)?, nullifier_accounts: built.nullifier_accounts })
    }
}
