-- Every version of the SDP Terms of Use an organization accepted, by whom and when. Append-only:
-- a new version adds a row and never replaces the acceptance before it, so `status` has one value.
-- `organizations.terms_accepted_version` stays the version sent with the mainnet request.
CREATE TABLE organization_terms_acceptances (
  organization_id TEXT NOT NULL,
  terms_version TEXT NOT NULL CHECK (length(terms_version) BETWEEN 1 AND 64),
  accepted_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted')),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, terms_version)
);

ALTER TABLE organization_terms_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_terms_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY sdp_tenant_isolation ON organization_terms_acceptances
  USING (sdp_tenant_isolation_allows(organization_id))
  WITH CHECK (sdp_tenant_isolation_allows(organization_id));

ALTER TABLE organization_terms_acceptances
  ADD CONSTRAINT organization_terms_acceptances_organization_fk
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE NOT VALID,
  ADD CONSTRAINT organization_terms_acceptances_user_fk
    FOREIGN KEY (accepted_by_user_id) REFERENCES users(id) NOT VALID;
