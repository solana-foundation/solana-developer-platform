//! Verifies a transaction for its signer: the planner's verifier, answered over RPC. A wallet calls
//! [`Client::verify_message`] with the message that it signs, of any version.

use sdp_intents_planner::{verify_transaction_labeled, AccountMap, Transaction, VerifiedTransaction, VerifyStep};
use sdp_intents_spec::Address;

use crate::message::{LookupTable, WireMessage};
use crate::{Client, ClientError};

/// Each `verify_intent` needs its two version accounts, then the accounts that its recipe and its
/// message read. A plan of many intents asks for each kind in one call.
const MAX_FETCH_ROUNDS: usize = 8;

impl Client {
    /// The plan message that `message` proves, and the instructions that no segment holds. `known`
    /// holds the intents that the signer knows, such as its plan's, which the message of a private
    /// intent renders from. `book` is the signer's book of labels, as the plan request names it.
    pub fn verify_message(
        &self,
        message: &[u8],
        known: &[&[u8]],
        book: Option<&Address>,
    ) -> Result<VerifiedTransaction, ClientError> {
        self.verify(&self.decode(&WireMessage::parse(message)?)?, known, book)
    }

    pub fn verify(
        &self,
        transaction: &Transaction,
        known: &[&[u8]],
        book: Option<&Address>,
    ) -> Result<VerifiedTransaction, ClientError> {
        let mut accounts = AccountMap::default();

        for _ in 0..MAX_FETCH_ROUNDS {
            match verify_transaction_labeled(transaction, &accounts, known, book)? {
                VerifyStep::Fetch(addresses) => accounts.insert_fetched(&addresses, self.fetch(&addresses)?),
                VerifyStep::Done(verified) => return Ok(*verified),
            }
        }

        Err(ClientError::Decode("the verifier asked for accounts in more than 8 rounds".to_owned()))
    }

    /// The transaction of `message`, with the addresses of its lookup tables read over RPC.
    pub fn decode(&self, message: &WireMessage) -> Result<Transaction, ClientError> {
        Ok(message.decode(&self.lookup_tables(&message.lookup_tables())?)?)
    }

    /// The lookup tables at `addresses`, in one call, or none for none.
    pub fn lookup_tables(&self, addresses: &[sdp_intents_spec::Address]) -> Result<Vec<LookupTable>, ClientError> {
        if addresses.is_empty() {
            return Ok(Vec::new());
        }

        let fetched = self.fetch(addresses)?;

        let tables =
            addresses.iter().zip(&fetched).map(|(address, account)| LookupTable::read(*address, account.as_ref()));

        Ok(tables.collect::<Result<_, _>>()?)
    }
}
