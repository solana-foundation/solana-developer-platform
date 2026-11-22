use crate::rpc;

use solana_commitment_config::CommitmentConfig;
use solana_rpc_client::rpc_client::RpcClient;

use sdp_intents_planner::{
    Account, AccountMap, Plan, PlanRequest, Planner, ProviderSignature, RemoteAnswer, Simulation, SimulationResult,
    Step, VerifiedProvider,
};

use sdp_intents_spec::Address;

use crate::{fresh_address, instructions_only, prepared, ClientError, Prepared};
/// `getMultipleAccounts` takes at most 100 addresses.
const MAX_ACCOUNTS_PER_FETCH: usize = 100;

pub struct Client {
    pub(crate) rpc: RpcClient,
}

impl Client {
    /// Reads and simulates at `processed`, as the service does.
    pub fn new(url: impl ToString) -> Self {
        Self { rpc: RpcClient::new_with_commitment(url.to_string(), CommitmentConfig::processed()) }
    }

    pub fn prepare(&self, request: &PlanRequest<'_>) -> Result<Prepared, ClientError> {
        let plan = self.plan(request, None)?;
        let (blockhash, last_valid_block_height) =
            self.rpc.get_latest_blockhash_with_commitment(CommitmentConfig::confirmed())?;

        prepared(plan, blockhash, last_valid_block_height)
    }

    /// The plan with no message, for a caller that compiles the instructions into its own
    /// transaction. It reads no blockhash.
    pub fn prepare_instructions(&self, request: &PlanRequest<'_>) -> Result<Prepared, ClientError> {
        instructions_only(self.plan(request, None)?)
    }

    /// Plans `request` again with the provider's transaction as the endpoint's answer, as its signer
    /// verifies it: every postcondition and payer rule is checked in a new simulation. The result
    /// exists only when the plan consumed exactly `message`. Its message must be the one that the
    /// signer was shown.
    pub fn verify_provider_transaction(
        &self,
        request: &PlanRequest<'_>,
        message: &[u8],
        presigned: Vec<ProviderSignature>,
    ) -> Result<VerifiedProvider, ClientError> {
        let frozen = self.frozen(message, presigned)?;
        let plan = self.plan(request, Some(RemoteAnswer::transaction(frozen, Vec::new())))?;

        Ok(VerifiedProvider::of(plan, message)?)
    }

    /// The planner's loop. A remote call takes `answer` when it is set, and the endpoint otherwise.
    fn plan(&self, request: &PlanRequest<'_>, answer: Option<RemoteAnswer>) -> Result<Plan, ClientError> {
        let mut planner = Planner::new(request, fresh_address())?;
        let mut accounts = AccountMap::default();

        loop {
            match planner.next(&accounts)? {
                Step::Fetch(addresses) => accounts.insert_fetched(&addresses, self.fetch(&addresses)?),
                Step::Simulate(simulation) => planner.simulated(self.simulate(&simulation)?)?,
                Step::Call(call) => match &answer {
                    Some(answer) => planner.called(answer.clone())?,
                    None => planner.called(self.call_remote(&call)?)?,
                },
                Step::Shield(_) => match &answer {
                    Some(answer) => planner.called(answer.clone())?,
                    None => {
                        return Err(ClientError::Remote(
                            "a shielded spend needs the spender's shielded keys, which this client does not hold"
                                .to_owned(),
                        ))
                    }
                },
                Step::Done(plan) => return Ok(*plan),
            }
        }
    }

    /// Each account at `addresses`, in order, with `getMultipleAccounts` split at 100.
    pub fn accounts(&self, addresses: &[Address]) -> Result<Vec<Option<Account>>, ClientError> {
        self.fetch(addresses)
    }

    pub(crate) fn fetch(&self, addresses: &[Address]) -> Result<Vec<Option<Account>>, ClientError> {
        let mut fetched = Vec::with_capacity(addresses.len());

        for chunk in addresses.chunks(MAX_ACCOUNTS_PER_FETCH) {
            let keys: Vec<solana_address::Address> = chunk.iter().copied().map(rpc::solana_address).collect();
            let response = self.rpc.get_multiple_accounts_with_commitment(&keys, CommitmentConfig::processed())?;

            fetched.extend(response.value.into_iter().map(|account| {
                account.map(|account| Account {
                    owner: Address(account.owner.to_bytes()),
                    lamports: account.lamports,
                    data: account.data,
                })
            }));
        }

        Ok(fetched)
    }

    /// An RPC cannot set accounts before it simulates, so a simulation that starts from a projected
    /// state needs the service's simulator.
    fn simulate(&self, simulation: &Simulation) -> Result<SimulationResult, ClientError> {
        if !simulation.state.is_empty() {
            return Err(ClientError::Compile("an RPC cannot simulate from a projected state".to_owned()));
        }

        let transaction = rpc::simulation_transaction(simulation)?;
        let response = self.rpc.simulate_transaction_with_config(&transaction, rpc::simulation_config(simulation))?;

        rpc::simulation_result(response.value)
    }
}
