//! The bunker circuits' prover for a browser (`apps/intents-playground`): xark-wasm's bindings, linked
//! into one module that `wasm-bindgen` binds. The page proves a bunker owner's registration and
//! spends in a worker, so the owner's signature and text never leave the browser.

pub use xark_wasm::*;
