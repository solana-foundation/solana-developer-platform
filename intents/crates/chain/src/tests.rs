use solana_hash::Hash;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;

use serde_json::json;
use solana_rpc_client::mock_sender::MocksMap;
use solana_rpc_client_api::request::RpcRequest;

use super::*;

/// Two plans within the age share one `getLatestBlockhash`.
#[tokio::test]
async fn plans_share_a_recent_blockhash() {
    let answer = json!({ "context": { "slot": 1 }, "value": { "blockhash": Hash::new_from_array([7; 32]).to_string(), "lastValidBlockHeight": 150 } });
    let mocks: MocksMap = [(RpcRequest::GetLatestBlockhash, answer)].into_iter().collect();
    let rpc = CachedRpc::with_client(
        RpcClient::new_mock_with_mocks_map("fails", mocks),
        "ws://unused",
        DEFAULT_MAX_AGE,
        SimulateIn::Rpc,
    );

    let first = rpc.latest_blockhash().await.unwrap();
    let second = rpc.latest_blockhash().await.unwrap();

    assert_eq!(first, second);
    assert_eq!(first.last_valid_block_height, 150);
    assert_eq!(rpc.calls().get_latest_blockhash, 1);
}
