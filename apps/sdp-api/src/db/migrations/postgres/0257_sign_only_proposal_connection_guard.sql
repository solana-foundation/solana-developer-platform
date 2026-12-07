-- A sign-only proposal is refused on a deactivated Connection, whichever
-- revision inserts it. The trigger share-locks the wallet's Connection, so an
-- insert waits out a deleted organization's secret retirement, which holds the
-- Connection while it checks for in-flight work, and then reads the Connection
-- as retirement left it. The repository's own guard does the same; this one
-- also covers a request still served by the previous revision. Importing a
-- legacy row (signing_origin 'legacy') starts no new work, so history of an
-- archived wallet still imports.

SET LOCAL lock_timeout = '5s';

CREATE FUNCTION sdp_sign_only_proposal_connection_active() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    connection_status TEXT;
BEGIN
    SELECT connection.status INTO connection_status
      FROM custody_wallets wallet
      JOIN custody_connections connection ON connection.id = wallet.custody_connection_id
     WHERE wallet.id = NEW.custody_wallet_id
       FOR SHARE OF connection;
    IF connection_status = 'deactivated' THEN
        RAISE check_violation USING
            CONSTRAINT = 'custody_proposals_connection_active',
            MESSAGE = 'Sign-only proposal names a deactivated custody connection';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER custody_proposals_connection_active
    BEFORE INSERT ON custody_proposals
    FOR EACH ROW
    WHEN (NEW.kind = 'sign_only' AND NEW.signing_origin = 'request')
    EXECUTE FUNCTION sdp_sign_only_proposal_connection_active();
