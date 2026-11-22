use std::sync::{Mutex, PoisonError};

use crate::bunker::{bunker_json_answer, owner_messages_json_answer};
use crate::landed::landed_json_answer;
use crate::verification::step_json;
/// The input that JavaScript writes and the output that it reads. Both live in the module's memory,
/// so JavaScript reads them through a pointer.
static INPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static OUTPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

/// Resizes the input to `len` bytes and returns where it starts. The pointer is valid until the
/// next call.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn input(len: usize) -> *mut u8 {
    let mut input = INPUT.lock().unwrap_or_else(PoisonError::into_inner);
    input.clear();
    input.resize(len, 0);

    input.as_mut_ptr()
}

/// Runs [`crate::step`] on the input, and returns the length of the JSON that [`output`] points at.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn verify() -> usize {
    let answer = step_json(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    write_output(answer)
}

/// Reads what a landed transaction reports for each intent, and returns the length of its JSON. The input of
/// this call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn landed() -> usize {
    let answer = landed_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    write_output(answer)
}

/// Derives a bunker's addresses from its owner, and returns the length of its JSON. The input of
/// this call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn bunker() -> usize {
    let answer = bunker_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    write_output(answer)
}

/// The bytes that a bunker's owner signs, and returns the length of their JSON. The input of this
/// call is JSON, not the layout above.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn owner_messages() -> usize {
    let answer = owner_messages_json_answer(&INPUT.lock().unwrap_or_else(PoisonError::into_inner)).to_string();
    write_output(answer)
}

#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.lock().unwrap_or_else(PoisonError::into_inner).as_ptr()
}

fn write_output(answer: String) -> usize {
    let mut output = OUTPUT.lock().unwrap_or_else(PoisonError::into_inner);
    *output = answer.into_bytes();
    output.len()
}
