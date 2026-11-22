use sdp_intents_spec::Address;

use crate::encoding::{address, base58};
use crate::envelope::reported;
use crate::reader::{Node, Sink};

/// A named cluster, such as `mainnet`, or the base58 genesis hash. [`read_cluster`] reads it.
pub(crate) fn cluster_text(genesis_hash: &Address) -> String {
    sdp_intents_spec::cluster::name(genesis_hash).map_or_else(|| base58(genesis_hash), str::to_owned)
}
/// A cluster's name, such as `mainnet`, or its genesis hash.
pub(crate) fn read_cluster(node: &Node<'_>, sink: &mut Sink) -> Option<Address> {
    let text = node.str(sink)?;

    match sdp_intents_spec::cluster::genesis_hash(text) {
        Some(hash) => Some(hash),
        None => reported(address(text), node, sink).map(Address),
    }
}
