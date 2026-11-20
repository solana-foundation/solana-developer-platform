//! The user tree as the circuits hash it: a Merkle tree of circom Poseidon nodes, 20 levels deep,
//! whose leaves are the registered owners in the order that they registered. An empty leaf is 0,
//! and an empty subtree hashes its two empty children.

pub use bunker_gadgets::tree::DEPTH;

use sdp_intents_bunker_proof::tree_node;

pub struct UserTree {
    levels: Vec<Vec<[u8; 32]>>,
}

/// A leaf's siblings and the side of each node on its path, leaf level first. A bit of 1 puts the
/// node on the right.
pub struct TreePath {
    pub siblings: [[u8; 32]; DEPTH],
    pub index_bits: [u64; DEPTH],
}

impl UserTree {
    pub fn new(leaves: Vec<[u8; 32]>) -> Result<Self, String> {
        let empty = empty_subtrees()?;
        let mut levels = vec![leaves];

        for empty in empty.iter().take(DEPTH) {
            let below = levels.last().ok_or("the tree has no level")?;
            let above = below
                .chunks(2)
                .map(|pair| match pair {
                    [left, right] => node(left, right),
                    [left] => node(left, empty),
                    _ => Err("a pair holds one or two nodes".to_owned()),
                })
                .collect::<Result<Vec<_>, _>>()?;
            levels.push(above);
        }

        Ok(Self { levels })
    }

    pub fn root(&self) -> Result<[u8; 32], String> {
        match self.levels.last().map(Vec::as_slice) {
            Some([root]) => Ok(*root),
            _ => empty_subtrees()?.get(DEPTH).copied().ok_or_else(|| "the tree has no root".to_owned()),
        }
    }

    /// The newest leaf, whose registration keeps [`Self::root`].
    pub fn newest_leaf(&self) -> Option<&[u8; 32]> {
        self.levels.first()?.last()
    }

    pub fn position(&self, leaf: &[u8; 32]) -> Option<usize> {
        self.levels.first()?.iter().position(|registered| registered == leaf)
    }

    pub fn path(&self, index: usize) -> Result<TreePath, String> {
        let empty = empty_subtrees()?;
        let sibling = |level: usize| -> Result<[u8; 32], String> {
            let nodes = self.levels.get(level).ok_or("the tree is too shallow")?;
            let fallback = *empty.get(level).ok_or("the tree is too shallow")?;

            Ok(nodes.get((index >> level) ^ 1).copied().unwrap_or(fallback))
        };

        let siblings = (0..DEPTH).map(sibling).collect::<Result<Vec<_>, _>>()?;

        Ok(TreePath {
            siblings: siblings.try_into().map_err(|_| "a path has one sibling for each level")?,
            index_bits: core::array::from_fn(|level| u64::from((index >> level) & 1 == 1)),
        })
    }
}

/// The hash of an empty subtree at each level, leaf level first, and the empty root last.
fn empty_subtrees() -> Result<[[u8; 32]; DEPTH + 1], String> {
    let mut empty = [[0u8; 32]; DEPTH + 1];

    for level in 1..=DEPTH {
        let below = *empty.get(level.saturating_sub(1)).ok_or("no level below")?;
        *empty.get_mut(level).ok_or("no level")? = node(&below, &below)?;
    }

    Ok(empty)
}

/// A node of the tree, as the program hashes it.
fn node(left: &[u8; 32], right: &[u8; 32]) -> Result<[u8; 32], String> {
    tree_node(left, right).map_err(|cause| format!("{cause:?}"))
}
