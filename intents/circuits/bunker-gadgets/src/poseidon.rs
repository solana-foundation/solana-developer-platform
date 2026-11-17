//! Poseidon with circom's BN254 x^5 parameters, as light-poseidon, Solana's `sol_poseidon`
//! syscall, and the Privacy Rings pool compute it: a capacity element of 0, then the inputs, then
//! half the full rounds, the partial rounds, and the other half of the full rounds, each an
//! add-round-key, an S-box, and the MDS mix. Each width is its own function, because Xark unrolls a
//! loop only over a literal bound.

use xark::Field;

use crate::constants::{width2, width3, width5, width7, width8, width9, width13};

macro_rules! circom_poseidon {
    ($name:ident, $parameters:ident, $inputs:literal, $width:literal, $rounds:literal, $last_partial:literal) => {
        pub fn $name(inputs: [Field; $inputs]) -> Field {
            let mut state = [Field::from(0u8); $width];
            let mut i = 0usize;
            while i < $inputs {
                state[i + 1] = inputs[i];
                i += 1;
            }

            let mut round = 0usize;
            while round < $rounds {
                let mut j = 0usize;
                while j < $width {
                    state[j] = state[j] + Field::constant($parameters::ARK[round * $width + j]);
                    j += 1;
                }

                if round < 4usize || round >= $last_partial {
                    let mut j = 0usize;
                    while j < $width {
                        state[j] = state[j].pow(5);
                        j += 1;
                    }
                } else {
                    state[0] = state[0].pow(5);
                }

                let mut mixed = [Field::from(0u8); $width];
                let mut row = 0usize;
                while row < $width {
                    let mut column = 0usize;
                    while column < $width {
                        mixed[row] = mixed[row] + state[column] * Field::constant($parameters::MDS[row][column]);
                        column += 1;
                    }
                    row += 1;
                }
                state = mixed;
                round += 1;
            }

            state[0]
        }
    };
}

// The rounds are 8 full ones and each width's partial ones, and the full rounds resume after
// 4 + the partial rounds.
circom_poseidon!(hash1, width2, 1usize, 2usize, 64usize, 60usize);
circom_poseidon!(hash2, width3, 2usize, 3usize, 65usize, 61usize);
circom_poseidon!(hash4, width5, 4usize, 5usize, 68usize, 64usize);
circom_poseidon!(hash6, width7, 6usize, 7usize, 71usize, 67usize);
circom_poseidon!(hash7, width8, 7usize, 8usize, 72usize, 68usize);
circom_poseidon!(hash8, width9, 8usize, 9usize, 71usize, 67usize);
circom_poseidon!(hash12, width13, 12usize, 13usize, 73usize, 69usize);
