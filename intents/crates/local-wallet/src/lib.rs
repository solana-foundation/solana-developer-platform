//! The playground's wallet, which holds the local keypairs so that the intents service holds none.
//! Only the caller talks to it: the page, or the e2e. Only for a local surfnet.
//!
//! | Route | Body | Returns |
//! | :-- | :-- | :-- |
//! | `GET /wallets` | | The keys, by name |
//! | `POST /send` | `{ message, presigned? }` | Checks each Privacy Rings spend, signs, and sends |
//! | `POST /shielded/build` | `{ spend, prover }`: the `spend` of a `build`, and `wallet` or `service` | The spend's pool instructions and nullifier accounts, which it records |
//! | `GET /ring`, `POST /ring/shield` | `{ address, lamports }` | Each key's private balances, and a deposit of SOL |
//! | `POST /ring/asset` | `{ payer, mint }` | Creates the pool's SPL interface for a mint, on the local surfnet |

mod controllers;
mod error;
mod http;
mod keys;
mod loopback;
mod requests;
mod services;
mod state;

pub use controllers::router;
pub use error::WalletError;
pub use keys::Keys;
pub use loopback::LoopbackAddr;
pub use services::ring::Registration;
use state::fingerprint;
pub use state::Wallet;
