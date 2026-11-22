use sdp_intents_planner::{ShieldedCircuit, ShieldedLeg, ShieldedNote, ShieldedSpend};
use sdp_intents_spec::wire::{DocumentIdV1, PodU16, SemverV1};
use sdp_intents_spec::{Address, ShieldedProtocol};
use serde::{Deserialize, Deserializer};

use crate::WalletError;

#[derive(Deserialize)]
pub(crate) struct BuildRequest {
    spend: Spend,
    #[serde(default)]
    pub prover: Prover,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Prover {
    #[default]
    Wallet,
    Service,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Spend {
    protocol: String,
    circuit: Circuit,
    #[serde(deserialize_with = "super::address")]
    spender: Address,
    #[serde(deserialize_with = "super::address")]
    fee_payer: Address,
    #[serde(deserialize_with = "super::address")]
    rent_payer: Address,
    #[serde(default)]
    notes: Vec<Note>,
    #[serde(default)]
    deposits: Vec<Leg>,
    #[serde(default)]
    withdrawals: Vec<Leg>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Circuit {
    #[serde(deserialize_with = "super::address")]
    publisher: Address,
    name: String,
    #[serde(deserialize_with = "version")]
    version: SemverV1,
    #[serde(deserialize_with = "super::hex")]
    proving_keys: Vec<u8>,
}

#[derive(Deserialize)]
struct Note {
    #[serde(deserialize_with = "super::address")]
    owner: Address,
    #[serde(deserialize_with = "super::address")]
    asset: Address,
    #[serde(deserialize_with = "super::amount")]
    amount: u64,
    #[serde(default, deserialize_with = "super::hex")]
    data: Vec<u8>,
}

#[derive(Deserialize)]
struct Leg {
    #[serde(deserialize_with = "super::address")]
    account: Address,
    #[serde(deserialize_with = "super::address")]
    asset: Address,
    #[serde(deserialize_with = "super::amount")]
    amount: u64,
}

pub(crate) struct BuildInputs {
    pub spend: ShieldedSpend,
    pub fee_payer: Address,
    pub rent_payer: Address,
    pub prover: Prover,
}

impl BuildRequest {
    pub fn inputs(self) -> Result<BuildInputs, WalletError> {
        if self.spend.protocol != "privacy-rings" {
            return Err(WalletError::refused("protocol", "the wallet supports privacy-rings spends"));
        }

        let circuit = self.spend.circuit;
        let proving_keys =
            circuit.proving_keys.try_into().map_err(|_| WalletError::invalid_request("`provingKeys` is a SHA-256"))?;
        let id = DocumentIdV1 {
            publisher: circuit.publisher,
            name_hash: sdp_intents_registry_client::name_hash(&circuit.name),
            version: circuit.version,
        };

        Ok(BuildInputs {
            spend: ShieldedSpend {
                protocol: ShieldedProtocol::PrivacyRings,
                circuit: ShieldedCircuit { id, name: circuit.name, proving_keys },
                spender: self.spend.spender,
                notes: self
                    .spend
                    .notes
                    .into_iter()
                    .map(|note| ShieldedNote {
                        owner: note.owner,
                        asset: note.asset,
                        amount: note.amount,
                        data: note.data,
                    })
                    .collect(),
                deposits: self.spend.deposits.into_iter().map(Leg::value).collect(),
                withdrawals: self.spend.withdrawals.into_iter().map(Leg::value).collect(),
            },
            fee_payer: self.spend.fee_payer,
            rent_payer: self.spend.rent_payer,
            prover: self.prover,
        })
    }
}

impl Leg {
    fn value(self) -> ShieldedLeg {
        ShieldedLeg { account: self.account, asset: self.asset, amount: self.amount }
    }
}

fn version<'de, D: Deserializer<'de>>(deserializer: D) -> Result<SemverV1, D::Error> {
    let text = String::deserialize(deserializer)?;
    let parts = text.split('.').map(str::parse).collect::<Result<Vec<u16>, _>>().map_err(serde::de::Error::custom)?;
    let [major, minor, patch] = parts.as_slice() else {
        return Err(serde::de::Error::custom("expected major.minor.patch"));
    };

    Ok(SemverV1 { major: PodU16::new(*major), minor: PodU16::new(*minor), patch: PodU16::new(*patch) })
}
