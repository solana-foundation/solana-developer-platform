//! The bunker's user tree: a Merkle tree of circom Poseidon nodes, whose leaves are the registered
//! owners. An empty leaf is 0, and an empty subtree hashes its two empty children.

use xark::Field;

use crate::poseidon::hash2;

pub const DEPTH: usize = 20;

/// The root of the tree that holds `leaf` at the path of `siblings` and `index_bits`, leaf level
/// first. A bit of 1 puts the node on the right.
pub fn root(leaf: Field, siblings: [Field; DEPTH], index_bits: [Field; DEPTH]) -> Field {
    let mut node = leaf;
    let mut level = 0usize;
    while level < DEPTH {
        let bit = index_bits[level];
        bit.require_bool();

        let sibling = siblings[level];
        let left = node + bit * (sibling - node);
        let right = sibling + bit * (node - sibling);
        node = hash2([left, right]);
        level += 1;
    }

    node
}
