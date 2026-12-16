/** Legacy readers need the cutoff in prose; negotiated readers receive a structured deadline. */
export function custodyApprovalInstructions(deadline: Date | null): string {
  return deadline === null
    ? "Approve this transaction with your custody provider"
    : `Approve this transaction with your custody provider before ${deadline.toISOString()}`;
}
