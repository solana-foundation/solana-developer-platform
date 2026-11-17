//! BN254 field elements as 32 big-endian bytes, the form that the pool, `sol_poseidon` and the
//! circuits' public inputs share.

use spr_hasher::{Hasher as _, Poseidon};
use xark::Field;

/// circom's Poseidon of up to 12 elements.
pub fn poseidon(inputs: &[[u8; 32]]) -> Result<[u8; 32], String> {
    let slices: Vec<&[u8]> = inputs.iter().map(|input| input.as_slice()).collect();

    Poseidon::hashv(&slices).map_err(|cause| cause.to_string())
}

pub fn field(bytes: &[u8; 32]) -> Field {
    Field::from_be_bytes(bytes)
}

/// `a + b` in the field.
// A field's addition is modulo its prime, so it cannot overflow.
#[allow(clippy::arithmetic_side_effects)]
pub fn add(a: &[u8; 32], b: &[u8; 32]) -> Result<[u8; 32], String> {
    be_bytes(field(a) + field(b))
}

/// `a - b` in the field.
#[allow(clippy::arithmetic_side_effects)]
pub fn sub(a: &[u8; 32], b: &[u8; 32]) -> Result<[u8; 32], String> {
    be_bytes(field(a) - field(b))
}

/// The host value of `value`, which `xark` gives only as decimal.
pub fn be_bytes(value: Field) -> Result<[u8; 32], String> {
    value.to_decimal().bytes().try_fold([0u8; 32], |bytes, digit| {
        let digit = digit.checked_sub(b'0').filter(|digit| *digit < 10).ok_or("not a decimal digit")?;
        times_ten_plus(bytes, digit)
    })
}

fn times_ten_plus(bytes: [u8; 32], digit: u8) -> Result<[u8; 32], String> {
    let mut out = [0u8; 32];
    let carry = bytes.iter().zip(out.iter_mut()).rev().fold(u16::from(digit), |carry, (byte, out)| {
        let value = u16::from(*byte).saturating_mul(10).saturating_add(carry);
        *out = value.to_le_bytes()[0];
        value >> 8
    });

    match carry {
        0 => Ok(out),
        _ => Err("the value does not fit 32 bytes".to_owned()),
    }
}
