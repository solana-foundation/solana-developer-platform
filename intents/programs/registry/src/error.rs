use anchor_lang::prelude::*;

#[error_code]
pub enum RegistryError {
    #[msg("A name holds 1 to 64 letters, digits, '.', '-', and '_'")]
    BadName,
    #[msg("The name hash is not the SHA-256 of the name")]
    WrongNameHash,
    #[msg("The signer is not the authority that the instruction needs")]
    WrongAuthority,
    #[msg("An account is not the registry account that the instruction needs")]
    WrongAccount,
    #[msg("The index is of another kind")]
    WrongIndexKind,
    #[msg("The buffer is written by another key, or its length differs")]
    WrongBuffer,
    #[msg("The bytes reach past the end of the buffer")]
    OutOfBuffer,
    #[msg("The document is larger than 10,000 bytes")]
    DocumentTooLarge,
    #[msg("The buffer does not hash to the hash in the instruction")]
    WrongDocumentHash,
    #[msg("The document does not parse, or breaks a limit")]
    BadDocument,
    #[msg("The document's id does not match the index")]
    WrongDocumentId,
    #[msg("The interface index does not list the interface version that the implementation names")]
    InterfaceVersionNotPublished,
    #[msg("The version is published already")]
    AlreadyPublished,
    #[msg("The index does not list the version")]
    VersionNotPublished,
    #[msg("The head version cannot be removed. Move the head first.")]
    RemovesHead,
    #[msg("The interface approves the implementation already")]
    AlreadyApproved,
    #[msg("The implementation or the version is not approved")]
    NotApproved,
    #[msg("verify_intent runs only as a top-level instruction")]
    NotTopLevel,
    #[msg("The span of verify_intent runs past the end of the transaction")]
    SpanPastEnd,
    #[msg("The intent turns off verifyIntent")]
    VerificationOff,
    #[msg("A Lighthouse instruction differs from what the postconditions assert")]
    WrongAssertions,
    #[msg("The implementation refuses the intent")]
    RecipeRefused,
    #[msg("An account differs from the one that the implementation derives at its place")]
    WrongRecipeAccount,
    #[msg("A registry instruction that checks intents is in the span of verify_intent")]
    RegistryInstructionInSpan,
    #[msg("An instruction differs from what the implementation builds")]
    WrongInstruction,
    #[msg("The builder returned no HashedReadyV1")]
    BadBuilderResult,
    #[msg("The instructions do not hash to the builder's hash")]
    WrongInstructionsHash,
    #[msg("A builder signer does not sign a built instruction")]
    UnsignedBuilderSigner,
    #[msg("The builder roles do not name one role for each account of the built instructions")]
    WrongBuilderRoles,
    #[msg("An account's role is not the union of its roles in the span and the fee payer slot")]
    WrongRole,
    #[msg("The version was removed. A removed version cannot be published, approved, or made the head again.")]
    VersionRemoved,
    #[msg("The fee payer of verify_intent is not a writable signer")]
    FeePayerNotSigner,
    #[msg("The guarded accounts are not the accounts that the span can change")]
    WrongGuardedAccounts,
    #[msg("Lighthouse cannot assert the postconditions of the intent")]
    AssertionsRefused,
    #[msg("The layout states other counts than the segment holds")]
    WrongSegmentLayout,
    #[msg("The outputs differ from the implementation's or the builder's")]
    WrongOutputs,
    #[msg("A remote recipe needs the assertions, because verify_intent cannot rebuild its instructions")]
    RemoteNeedsAssertions,
    #[msg("A built instruction calls a program that the implementation's invokesOnly does not list")]
    ProgramNotListed,
    #[msg("verify_intent cannot check a recipe that returns a whole transaction")]
    WrongRecipeKind,
    #[msg("The implementation is for another cluster than the registry serves")]
    WrongCluster,
    #[msg("Only the registry admin creates organizations while the registry gates them")]
    OrganizationsGated,
    #[msg("The signer is not the upgrade authority of the registry program")]
    NotUpgradeAuthority,
    #[msg("The intent expired: the cluster's clock is past the layout's expiry")]
    IntentExpired,
    #[msg("The replacement is not another index of the same kind and interface")]
    WrongReplacement,
    #[msg("The intent is not the flow's step at its position, with the inputs that the flow binds")]
    NotTheFlowStep,
    #[msg("A postcondition of the intent does not hold after the instructions that check_intent checked")]
    PostconditionFailed,
    #[msg("The snapshot of the guarded accounts does not parse")]
    BadSnapshot,
    #[msg("A built instruction names a signer that is no payer, no signer input, and no builder account")]
    UnexpectedSigner,
    #[msg("The intent's message does not render: an account is missing, or the text is not printable")]
    BadMessage,
    #[msg("The witnesses of the intent outputs do not parse, or their count or accounts are wrong")]
    WrongWitness,
    #[msg("A witness builds other instructions than the accounts of its intent output hold")]
    WitnessDiffers,
    #[msg("A witness holds an intent output of its own")]
    NestedIntent,
    #[msg("A stated intent needs its builder, and the implementation names no stated payer")]
    NoStatedPayer,
    #[msg("The stated build differs from what the stated intent's own recipe builds")]
    WrongStatedBuild,
    #[msg(
        "A label is 1 to 30 printable characters without '|', '{', or '}', and a kind is 1 to 31 of a-z, 0-9, and '.'"
    )]
    BadLabel,
    #[msg("The list holds this label for another address")]
    LabelTaken,
    #[msg("A list holds at most 255 kinds")]
    TooManyKinds,
    #[msg("The list does not hold this address")]
    UnknownLabel,
    #[msg("A label hint names no entry of the list for that address, or names an address twice")]
    WrongLabelHint,
    #[msg("The lists of addresses, labels, and kinds differ in length")]
    UnevenLabels,
    #[msg("A built instruction calls Lighthouse or names the segment's Lighthouse memory, which holds its snapshots")]
    GuardMemoryInSpan,
    #[msg("A minor version of an interface moves or changes an input, an output, or a postcondition of another")]
    IncompatibleVersion,
    #[msg("A built instruction names a payer outside a funder slot, where it could pay more than rent")]
    PayerOutsideFunderSlot,
    #[msg("The signature does not authorize the canonical intent text and wallet context")]
    WrongAuthorization,
}
