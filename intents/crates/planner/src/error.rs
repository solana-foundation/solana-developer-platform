use core::fmt;

use sdp_intents_engine::EngineError;
use sdp_intents_render::{base58, RenderError};
use sdp_intents_spec::SpecError;

/// A runtime limit that a transaction can break.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    Accounts,
    Instructions,
    Bytes,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanError {
    Engine(EngineError),
    Spec(SpecError),
    /// The builder refused the intent, with its code and message.
    Refused {
        code: String,
        message: String,
    },
    /// The simulation failed, with the runtime error and the program logs.
    Simulation {
        error: String,
        logs: Vec<String>,
    },
    /// The builder set no return data, or another program set it.
    NoBuilderResult,
    /// The Clock sysvar holds no Unix time, or the validity window passes the last one.
    BadClock,
    /// The plan is not the flow's step at this position, with the inputs that the flow binds.
    NotTheFlowStep(u8),
    /// The result holds no scratch account, so the staged result cannot be read.
    NoScratch,
    /// The builder asked for accounts in more than 4 rounds.
    TooManyRounds,
    /// A remote recipe that returns a whole transaction, which prepare cannot plan yet.
    RemoteRecipe,
    /// The endpoint names this output with another address than the implementation binds, or leaves out
    /// an output that the implementation does not bind.
    RemoteOutput(u8),
    /// A remote or shielded recipe with `verify_intent` needs the assertions, because
    /// `verify_intent` cannot rebuild its instructions.
    RemoteNeedsAssertions,
    /// A shielded recipe's note is not one owner, a 32-byte asset, and an 8-byte amount.
    ShieldedNote,
    /// The caller's shielded spend calls another program than the recipe's pool, or holds no
    /// instruction.
    ShieldedSpend,
    /// The circuit that a shielded recipe names is not a circuit version of its protocol in the
    /// registry.
    ShieldedCircuit,
    /// A plan holds a shielded intent and another remote or shielded intent.
    ShieldedNotAlone,
    /// A flow recipe plans through its steps (`DESIGN.md`, 4.19), never as one intent.
    FlowRecipe,
    /// An intent output needs the intent that the recipe's accounts hold, as a witness.
    NoWitness,
    /// The witness of an intent output builds other instructions than the accounts hold.
    WitnessDiffers,
    /// A witness's recipe is not static or program, or its builder names a signer, so `verify_intent`
    /// cannot check it or a multisig cannot sign it.
    WitnessRecipe,
    /// A witness holds an intent output of its own.
    NestedIntent,
    /// A stated intent's recipe is not static or program, or its builder names a signer, so a
    /// multisig's builder cannot build it.
    StatedRecipe,
    /// The account at a stated intent's version address is not the registry's.
    NotAVersion(sdp_intents_spec::Address),
    /// The request holds another count of witnesses than the interface has intent outputs.
    WitnessCount {
        outputs: usize,
        witnesses: usize,
    },
    /// The provider's transaction breaks a rule of `DESIGN.md`, 4.16, which the text names.
    RemoteTransaction(&'static str),
    /// The endpoint answered instructions for a recipe that takes a transaction, or the reverse.
    RemoteAnswerKind,
    /// A replan of a provider's transaction did not consume that transaction, or consumed other
    /// bytes. Its message then proves nothing about the transaction.
    FrozenUnused,
    /// A provider signed for an account that the implementation does not list and the transaction does not
    /// create.
    ProviderSigner(sdp_intents_spec::Address),
    /// `next` ran while a simulation has no answer, or `simulated` ran with no simulation asked.
    OutOfOrder,
    /// The intent asks for a check that prepare cannot build yet, by its option name.
    Unavailable(&'static str),
    /// A postcondition or a payer rule does not hold in the simulation of the final transaction.
    CheckFailed(String),
    /// The implementations of a plan are for different clusters.
    ClustersDiffer,
    /// A document's publisher is not an organization of the registry.
    NotAnOrganization(sdp_intents_spec::Address),
    /// The signer's book is not a labels list of the registry.
    NotABook(sdp_intents_spec::Address),
    /// The book is not the list of the empty name of an account that signs, so its labels could be
    /// another party's.
    NotTheSignersBook(sdp_intents_spec::Address),
    /// The plan message is longer than a hardware wallet signs, with its length and the limit.
    MessageTooLong {
        used: usize,
        max: usize,
    },
    /// A signer is no payer, no signer input, and no account that a builder signs for.
    UnknownSigner(sdp_intents_spec::Address),
    /// The result of the final simulation does not hold one account for each that it observes.
    NoAccounts,
    /// The final simulation reports no compute units, so the plan cannot set its budget.
    NoUnits,
    /// A template does not parse. The compiler writes only templates that parse.
    BadTemplate,
    /// Text in the message is not printable ASCII, so a character could look like another.
    UnsafeText,
    /// A value names an account that is not resolved, or whose data is not fetched.
    Unresolved,
    /// The account that an `amount` display names is not a mint.
    NotAMint(sdp_intents_spec::Address),
    /// The state after a spend that runs with the intents cannot be derived from its legs.
    CannotProject(&'static str),
    /// The plan holds no intent.
    NoIntents,
    /// The recipe built no instructions, so no instruction can follow `verify_intent`.
    NoInstructions,
    /// The transaction breaks a runtime limit.
    DoesNotFit {
        limit: Limit,
        used: usize,
        max: usize,
    },
    /// No bump puts a registry address off the curve.
    NoRegistryAddress,
    /// No bump puts the Lighthouse memory address off the curve.
    NoMemoryAddress,
    /// The postconditions cannot be asserted with Lighthouse.
    Guard(sdp_intents_lighthouse::GuardError),
    /// A read interface plans no transaction. `Reader` reads it.
    ReadInterface,
    /// `Reader` reads only a read interface.
    NotARead,
    /// A read's builder returned an instruction or a signer.
    ReadBuilt,
    /// The read's output at this index is missing, or is not one value of its type.
    ReadOutput(u8),
    /// The read's outputs hold bytes after the last output.
    ReadTrailing,
    /// A program read runs its builder in a simulation, and no funder pays for it.
    NoFunder,
}

impl Limit {
    pub fn as_text(self) -> &'static str {
        match self {
            Self::Accounts => "accounts",
            Self::Instructions => "instructions",
            Self::Bytes => "bytes",
        }
    }
}

impl From<EngineError> for PlanError {
    fn from(error: EngineError) -> Self {
        Self::Engine(error)
    }
}

impl From<RenderError> for PlanError {
    fn from(error: RenderError) -> Self {
        match error {
            RenderError::Spec(error) => Self::Spec(error),
            RenderError::BadTemplate => Self::BadTemplate,
            RenderError::UnsafeText => Self::UnsafeText,
            RenderError::Unresolved => Self::Unresolved,
            RenderError::NotAMint(address) => Self::NotAMint(address),
            RenderError::FlowRecipe => Self::FlowRecipe,
            RenderError::NoWitness => Self::NoWitness,
            RenderError::Engine(error) => Self::Engine(error),
        }
    }
}

impl PlanError {
    /// `used` bytes or items are more than a borsh `u32` length holds.
    pub(crate) fn too_long(used: usize) -> Self {
        Self::DoesNotFit { limit: Limit::Bytes, used, max: usize::try_from(u32::MAX).unwrap_or(usize::MAX) }
    }
}

impl From<SpecError> for PlanError {
    fn from(error: SpecError) -> Self {
        Self::Spec(error)
    }
}

impl fmt::Display for PlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Engine(error) => write!(f, "{error}"),
            Self::Spec(error) => write!(f, "the builder result does not parse: {error}"),
            Self::Refused { code, message } => write!(f, "the builder refused: {code}: {message}"),
            Self::Simulation { error, .. } => write!(f, "the simulation failed: {error}"),
            Self::NotTheFlowStep(step) => write!(f, "the plan is not step {} of its flow, with the inputs that the flow binds", u16::from(*step) + 1),
            Self::BadClock => f.write_str("the Clock sysvar holds no Unix time, or the validity window passes the last one"),
            Self::NoBuilderResult => f.write_str("the builder returned no result"),
            Self::NoScratch => f.write_str("the simulation returned no scratch account"),
            Self::TooManyRounds => f.write_str("the builder asked for accounts in more than 4 rounds"),
            Self::RemoteRecipe => f.write_str("remote recipes that return a transaction are not supported yet"),
            Self::RemoteOutput(output) => write!(f, "the endpoint's output {output} differs from the implementation, or is missing"),
            Self::RemoteTransaction(rule) => write!(f, "the provider's transaction is refused: {rule}"),
            Self::RemoteAnswerKind => f.write_str("the endpoint's answer is not the kind that the recipe takes"),
            Self::FrozenUnused => {
                f.write_str("the request does not plan the provider's transaction, so its message proves nothing about it")
            }
            Self::ProviderSigner(address) => write!(
                f,
                "the provider signed for {}, which the implementation does not list and the transaction does not create",
                base58(address)
            ),
            Self::RemoteNeedsAssertions => f.write_str(
                "a remote or shielded recipe needs `assertions`, because verify_intent cannot rebuild its instructions",
            ),
            Self::ShieldedNote => f.write_str("a shielded note is not one owner, a 32-byte asset, and an 8-byte amount"),
            Self::ShieldedSpend => f.write_str("the shielded spend calls another program than the pool, or is empty"),
            Self::ShieldedNotAlone => {
                f.write_str("a plan with a shielded intent holds no other remote or shielded intent. Plan them apart.")
            }
            Self::ShieldedCircuit => {
                f.write_str("the recipe's circuit is not a published circuit of its protocol in the registry")
            }
            Self::FlowRecipe => f.write_str("a flow recipe plans one step at a time, through `POST /v1/intents`"),
            Self::NoWitness => f.write_str("an intent output needs the intent that the accounts hold, as a witness"),
            Self::WitnessRecipe => f.write_str("a witness needs a static or program recipe whose builder names no signer"),
            Self::NestedIntent => f.write_str("a witness holds an intent output of its own"),
            Self::StatedRecipe => {
                f.write_str("a stated intent needs a static or program recipe whose builder names no signer")
            }
            Self::NotAVersion(address) => {
                write!(f, "{} is not a version account of the registry", base58(address))
            }
            Self::WitnessCount { outputs, witnesses } => {
                write!(f, "the interface has {outputs} intent outputs, and the request holds {witnesses} witnesses")
            }
            Self::WitnessDiffers => {
                f.write_str("the witness builds other instructions than the accounts hold, so it is not their intent")
            }
            Self::OutOfOrder => f.write_str("the planner steps ran out of order"),
            Self::Unavailable(option) => write!(
                f,
                "the intent sets `options.{option}`, and prepare cannot build that check yet. Set it to false to plan without it."
            ),
            Self::CheckFailed(check) => write!(f, "the simulation breaks a guarantee: {check}"),
            Self::UnknownSigner(address) => write!(f, "{} signs, and no role names it", base58(address)),
            Self::ClustersDiffer => f.write_str("the implementations of the plan are for different clusters"),
            Self::NotAnOrganization(address) => {
                write!(f, "{} is not an organization of the registry", base58(address))
            }
            Self::NotABook(address) => {
                write!(f, "{} is not a labels list of the registry", base58(address))
            }
            Self::NotTheSignersBook(address) => {
                write!(f, "{} is not the book of an account that signs, so its labels could be another party's", base58(address))
            }
            Self::MessageTooLong { used, max } => {
                write!(f, "the message is {used} bytes, and a hardware wallet signs at most {max}. Plan fewer intents.")
            }
            Self::NoAccounts => f.write_str("the simulation returned another number of accounts than it observes"),
            Self::NoUnits => f.write_str("the simulation reports no compute units"),
            Self::BadTemplate => f.write_str("a template does not parse"),
            Self::UnsafeText => f.write_str("the message holds text that is not printable ASCII"),
            Self::Unresolved => f.write_str("a value names an account that is not loaded"),
            Self::NotAMint(address) => write!(f, "{} is not a mint", base58(address)),
            Self::CannotProject(reason) => write!(f, "the state after the spend cannot be projected: {reason}"),
            Self::NoIntents => f.write_str("the plan holds no intent"),
            Self::NoInstructions => f.write_str("the recipe built no instructions"),
            Self::DoesNotFit { limit, used, max } => write!(
                f,
                "the transaction needs {used} {}, and the limit is {max}. Turn off `assertions` or `verifyIntent` in an intent, or plan fewer intents.",
                limit.as_text()
            ),
            Self::NoRegistryAddress => f.write_str("no bump puts a registry address off the curve"),
            Self::NoMemoryAddress => f.write_str("no bump puts the Lighthouse memory address off the curve"),
            Self::Guard(error) => write!(f, "the assertions cannot guard the intent: {error}"),
            Self::ReadInterface => f.write_str("a read interface plans no transaction. Read it with POST /v1/read"),
            Self::NotARead => f.write_str("the interface is not a read interface"),
            Self::ReadBuilt => f.write_str("the read's builder returned an instruction or a signer"),
            Self::ReadOutput(output) => write!(f, "output {output} of the read is missing, or is not a value of its type"),
            Self::ReadTrailing => f.write_str("the read's outputs hold bytes after the last output"),
            Self::NoFunder => f.write_str("a program read needs a funded `funder` to simulate its builder over RPC"),
        }
    }
}

impl std::error::Error for PlanError {}
