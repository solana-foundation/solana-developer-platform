-- Keep proof separate. The previous revision has prepared SELECT * queries
-- against the build table, whose result type must survive the rollout.
CREATE TABLE earn_redemption_release_proofs (
    transaction_id text PRIMARY KEY,
    organization_id text NOT NULL,
    creation_signature text NOT NULL CHECK (length(creation_signature) > 0),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'))
);

ALTER TABLE earn_redemption_release_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE earn_redemption_release_proofs FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON earn_redemption_release_proofs
    USING (sdp_tenant_isolation_allows(organization_id))
    WITH CHECK (sdp_tenant_isolation_allows(organization_id));

ALTER TABLE earn_redemption_release_proofs ADD CONSTRAINT earn_release_proof_build_fk
    FOREIGN KEY (transaction_id) REFERENCES earn_wallet_withdrawal_request_transactions(id)
    ON DELETE CASCADE NOT VALID;

CREATE FUNCTION sdp_earn_release_proof_immutable() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status = 'active' AND NEW.status = 'archived'
       AND (NEW.transaction_id, NEW.organization_id, NEW.creation_signature)
           IS NOT DISTINCT FROM (OLD.transaction_id, OLD.organization_id, OLD.creation_signature)
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Redemption release proof is immutable';
END;
$$;
CREATE TRIGGER earn_release_proof_immutable
BEFORE UPDATE ON earn_redemption_release_proofs
FOR EACH ROW EXECUTE FUNCTION sdp_earn_release_proof_immutable();
