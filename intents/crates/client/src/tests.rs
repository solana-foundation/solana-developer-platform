use super::*;
use sdp_intents_compiler::Catalog;
use sdp_intents_spec::Address;

#[test]
fn each_scratch_address_is_new() {
    assert_ne!(fresh_address(), fresh_address());
}

/// Prepares the mainnet USDC transfer of the fixtures against `SDP_INTENTS_RPC_URL`, a mainnet
/// RPC: two fetches, the final simulation, and the checks.
#[test]
#[ignore = "needs a mainnet RPC in SDP_INTENTS_RPC_URL"]
fn plans_an_spl_transfer_over_rpc() {
    let url = std::env::var("SDP_INTENTS_RPC_URL").unwrap();
    let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
    catalog.compile_interface(include_str!("../../../definitions/solana.org/interfaces/token/transfer.json")).unwrap();
    catalog
        .compile_implementation(include_str!("../../../definitions/solana.org/implementations/splToken/transfer.json"))
        .unwrap();
    let plan = catalog.compile_plan(include_str!("../../../fixtures/plans/mainnet/usdc-transfer.json")).unwrap();

    let prepared = Client::new(url).prepare(&plan_request(&plan)).unwrap();

    assert_eq!(prepared.plan.intents[0].span.len(), 2);
    assert_eq!(prepared.compiled.unwrap().message.version(), MessageVersion::V1);
}
