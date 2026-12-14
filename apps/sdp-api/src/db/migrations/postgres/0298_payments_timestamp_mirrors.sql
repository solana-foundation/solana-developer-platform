-- See ADR 0014. Define the functions before taking table locks. If a
-- table is busy, NOWAIT rolls this module back for the runner to retry.
CREATE FUNCTION sdp_mirror_payment_recurring_payment_activation_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_recurring_payment_lifecycle_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_recurring_payment_update_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_recurring_payment_update_events()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_recurring_payments()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.first_collection_at_ts := sdp_mirror_timestamp(
    NEW.first_collection_at, OLD.first_collection_at, OLD.first_collection_at_ts);
  NEW.next_collection_due_at_ts := sdp_mirror_timestamp(
    NEW.next_collection_due_at, OLD.next_collection_due_at, OLD.next_collection_due_at_ts);
  NEW.plan_created_at_ts := sdp_mirror_timestamp(
    NEW.plan_created_at, OLD.plan_created_at, OLD.plan_created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_requests()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.canceled_at_ts := sdp_mirror_timestamp(
    NEW.canceled_at, OLD.canceled_at, OLD.canceled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.last_checked_at_ts := sdp_mirror_timestamp(
    NEW.last_checked_at, OLD.last_checked_at, OLD.last_checked_at_ts);
  NEW.last_verified_at_ts := sdp_mirror_timestamp(
    NEW.last_verified_at, OLD.last_verified_at, OLD.last_verified_at_ts);
  NEW.signature_scan_stuck_since_ts := sdp_mirror_timestamp(
    NEW.signature_scan_stuck_since, OLD.signature_scan_stuck_since, OLD.signature_scan_stuck_since_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_subscription_authority_revocations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_subscription_collection_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.attempted_at_ts := sdp_mirror_timestamp(
    NEW.attempted_at, OLD.attempted_at, OLD.attempted_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.due_at_ts := sdp_mirror_timestamp(
    NEW.due_at, OLD.due_at, OLD.due_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_subscription_plans()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_subscriptions()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.cancel_at_ts := sdp_mirror_timestamp(
    NEW.cancel_at, OLD.cancel_at, OLD.cancel_at_ts);
  NEW.canceled_at_ts := sdp_mirror_timestamp(
    NEW.canceled_at, OLD.canceled_at, OLD.canceled_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.current_period_start_at_ts := sdp_mirror_timestamp(
    NEW.current_period_start_at, OLD.current_period_start_at, OLD.current_period_start_at_ts);
  NEW.next_collection_due_at_ts := sdp_mirror_timestamp(
    NEW.next_collection_due_at, OLD.next_collection_due_at, OLD.next_collection_due_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_transfer_batch_retries()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_transfer_batches()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_transfer_recipients()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

CREATE FUNCTION sdp_mirror_payment_transfers()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.block_time_ts := sdp_mirror_timestamp(
    NEW.block_time, OLD.block_time, OLD.block_time_ts);
  NEW.confirmed_at_ts := sdp_mirror_timestamp(
    NEW.confirmed_at, OLD.confirmed_at, OLD.confirmed_at_ts);
  NEW.created_at_ts := sdp_mirror_timestamp(
    NEW.created_at, OLD.created_at, OLD.created_at_ts);
  NEW.finalization_last_polled_at_ts := sdp_mirror_timestamp(
    NEW.finalization_last_polled_at, OLD.finalization_last_polled_at, OLD.finalization_last_polled_at_ts);
  NEW.provider_observed_at_ts := sdp_mirror_timestamp(
    NEW.provider_observed_at, OLD.provider_observed_at, OLD.provider_observed_at_ts);
  NEW.provider_status_last_polled_at_ts := sdp_mirror_timestamp(
    NEW.provider_status_last_polled_at, OLD.provider_status_last_polled_at, OLD.provider_status_last_polled_at_ts);
  NEW.submission_started_at_ts := sdp_mirror_timestamp(
    NEW.submission_started_at, OLD.submission_started_at, OLD.submission_started_at_ts);
  NEW.updated_at_ts := sdp_mirror_timestamp(
    NEW.updated_at, OLD.updated_at, OLD.updated_at_ts);
  RETURN NEW;
END;
$$;

LOCK TABLE
  payment_recurring_payment_activation_attempts,
  payment_recurring_payment_lifecycle_attempts,
  payment_recurring_payment_update_attempts,
  payment_recurring_payment_update_events,
  payment_recurring_payments,
  payment_requests,
  payment_subscription_authority_revocations,
  payment_subscription_collection_attempts,
  payment_subscription_plans,
  payment_subscriptions,
  payment_transfer_batch_retries,
  payment_transfer_batches,
  payment_transfer_recipients,
  payment_transfers
IN ACCESS EXCLUSIVE MODE NOWAIT;

ALTER TABLE payment_recurring_payment_activation_attempts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_recurring_payment_activation_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payment_activation_attempts();

ALTER TABLE payment_recurring_payment_lifecycle_attempts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_recurring_payment_lifecycle_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payment_lifecycle_attempts();

ALTER TABLE payment_recurring_payment_update_attempts
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_recurring_payment_update_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payment_update_attempts();

ALTER TABLE payment_recurring_payment_update_events
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON payment_recurring_payment_update_events
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payment_update_events();

ALTER TABLE payment_recurring_payments
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN first_collection_at_ts TIMESTAMPTZ,
  ADD COLUMN next_collection_due_at_ts TIMESTAMPTZ,
  ADD COLUMN plan_created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  first_collection_at, first_collection_at_ts,
  next_collection_due_at, next_collection_due_at_ts,
  plan_created_at, plan_created_at_ts,
  updated_at, updated_at_ts
ON payment_recurring_payments
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_recurring_payments();

ALTER TABLE payment_requests
  ADD COLUMN canceled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN last_checked_at_ts TIMESTAMPTZ,
  ADD COLUMN last_verified_at_ts TIMESTAMPTZ,
  ADD COLUMN signature_scan_stuck_since_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  canceled_at, canceled_at_ts,
  created_at, created_at_ts,
  last_checked_at, last_checked_at_ts,
  last_verified_at, last_verified_at_ts,
  signature_scan_stuck_since, signature_scan_stuck_since_ts,
  updated_at, updated_at_ts
ON payment_requests
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_requests();

ALTER TABLE payment_subscription_authority_revocations
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_subscription_authority_revocations
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscription_authority_revocations();

ALTER TABLE payment_subscription_collection_attempts
  ADD COLUMN attempted_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN due_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  attempted_at, attempted_at_ts,
  created_at, created_at_ts,
  due_at, due_at_ts,
  updated_at, updated_at_ts
ON payment_subscription_collection_attempts
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscription_collection_attempts();

ALTER TABLE payment_subscription_plans
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_subscription_plans
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscription_plans();

ALTER TABLE payment_subscriptions
  ADD COLUMN cancel_at_ts TIMESTAMPTZ,
  ADD COLUMN canceled_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN current_period_start_at_ts TIMESTAMPTZ,
  ADD COLUMN next_collection_due_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  cancel_at, cancel_at_ts,
  canceled_at, canceled_at_ts,
  created_at, created_at_ts,
  current_period_start_at, current_period_start_at_ts,
  next_collection_due_at, next_collection_due_at_ts,
  updated_at, updated_at_ts
ON payment_subscriptions
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_subscriptions();

ALTER TABLE payment_transfer_batch_retries
  ADD COLUMN created_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts
ON payment_transfer_batch_retries
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_transfer_batch_retries();

ALTER TABLE payment_transfer_batches
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_transfer_batches
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_transfer_batches();

ALTER TABLE payment_transfer_recipients
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  created_at, created_at_ts,
  updated_at, updated_at_ts
ON payment_transfer_recipients
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_transfer_recipients();

ALTER TABLE payment_transfers
  ADD COLUMN block_time_ts TIMESTAMPTZ,
  ADD COLUMN confirmed_at_ts TIMESTAMPTZ,
  ADD COLUMN created_at_ts TIMESTAMPTZ,
  ADD COLUMN finalization_last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN provider_observed_at_ts TIMESTAMPTZ,
  ADD COLUMN provider_status_last_polled_at_ts TIMESTAMPTZ,
  ADD COLUMN submission_started_at_ts TIMESTAMPTZ,
  ADD COLUMN updated_at_ts TIMESTAMPTZ;

CREATE TRIGGER zz_mirror_timestamps
BEFORE INSERT OR UPDATE OF
  block_time, block_time_ts,
  confirmed_at, confirmed_at_ts,
  created_at, created_at_ts,
  finalization_last_polled_at, finalization_last_polled_at_ts,
  provider_observed_at, provider_observed_at_ts,
  provider_status_last_polled_at, provider_status_last_polled_at_ts,
  submission_started_at, submission_started_at_ts,
  updated_at, updated_at_ts
ON payment_transfers
FOR EACH ROW EXECUTE FUNCTION sdp_mirror_payment_transfers();
