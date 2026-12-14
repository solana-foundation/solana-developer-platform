// These lists freeze the row shape for prepared statements across additive
// migrations. Extend a projection only when its mapper needs another field.
export const projections = {
  asset_profiles: `
    id, organization_id, project_id, token_id, asset_category, asset_type, asset_type_version,
    issuance_metadata, public_metadata, status, created_by, created_at, updated_at`,
  counterparties: `
    id, organization_id, project_id, external_id, entity_type, display_name, created_by,
    created_at, updated_at, status, provider_data, mural_organization_id`,
  counterparty_accounts: `
    id, organization_id, project_id, counterparty_id, account_kind, label, details,
    provider_account_data, status, created_at, updated_at, network, address`,
  counterparty_provider_accounts: `
    id, organization_id, project_id, counterparty_id, provider, provider_customer_reference,
    status, metadata, created_at, updated_at, external_account_reference, fiat_currency,
    destination_country, provider_status, payment_rail, kind`,
  custody_proposals: `
    id, organization_id, project_id, custody_wallet_id, payment_transfer_id, provider,
    binding, status, provider_phase, authorization_state, provider_transaction_id,
    provider_status, provider_sub_status, submission_started_at, first_missing_at, refused_at,
    refusal_reason, refusal_message, cancel_requested_at, cancel_attempt, cancel_declined_at,
    cancel_acknowledged_at, alerted_at, version, recheck_requested_at, next_check_at,
    last_checked_at, last_polled_at, created_at, updated_at, kind, signing_deadline, movement,
    request_id, signing_origin`,
  custody_wallets: `
    id, wallet_id, public_key, label, purpose, status, created_at, updated_at,
    custody_connection_id, idempotency_request_id, idempotency_fingerprint, provider_policy,
    policy_check_claimed_at, organization_id, project_id, provider, environment`,
  earn_movements: `
    id, organization_id, project_id, environment, provider, execution_model, direction,
    position_id, status, failure_reason, confirmed_at, settled_at, denomination,
    amount_requested, amount_settled, fee_amount, min_shares_out, shares_out, payout_token,
    custody_wallet_id, vault_address, source_address, destination_address, provider_reference,
    signature, signed_transaction, last_valid_block_height, request_id,
    idempotency_fingerprint, provider_data, created_by, initiated_by_key_id, created_at,
    updated_at, reconciliation_attempted_at, creates_share_account, share_ata_rent_funder,
    owner_address, unknown_signature_observed_at, token_amount_settled, chain_finalized_at,
    withdrawal_request_id, deposit_receipt_observed_at, strategy_reference,
    observation_due_at, observation_claim_token, observation_claim_until`,
  earn_onboarding_customers: `
    id, organization_id, project_id, provider, counterparty_id, environment, entity_type,
    moderator_guid, organization_guid, person_guid, status, created_at, updated_at`,
  earn_positions: `
    id, organization_id, project_id, environment, provider, kind, custody_wallet_id,
    vault_address, share_mint, token_mint, label, created_by, created_at, updated_at,
    activated_at, closed_at, share_ata_rent_funder, owner_address, strategy_id,
    strategy_reference, cost_basis_known`,
  earn_strategies: `
    id, provider, provider_reference, name, source_kind, underlying_source, deposit_mints,
    share_mint, apy_type, current_apy, liquidity_term, redemption_delay_days, risk_metadata,
    status, environment, created_at, updated_at, host_cluster, catalogue_delisted_at,
    rate_observed_at`,
  earn_vault_withdrawal_request_actions: `
    id, organization_id, project_id, environment, withdrawal_request_id, action, status,
    signature, signed_transaction, last_valid_block_height, client_request_id,
    idempotency_fingerprint, failure_reason, confirmed_at, settled_at, created_by,
    initiated_by_key_id, created_at, updated_at, last_checked_at,
    unknown_signature_observed_at, absent_creation_observed_at, observation_due_at,
    observation_claim_token, observation_claim_until`,
  earn_vault_withdrawal_requests: `
    id, organization_id, project_id, environment, provider, position_id, custody_wallet_id,
    owner_address, external_owner_address, vault_address, token_mint, share_mint,
    request_address, status, shares, quoted_assets, share_decimals, asset_decimals,
    discount_bps, nonce, creation_timestamp, maturity_timestamp, deadline_timestamp,
    client_request_id, idempotency_fingerprint, creation_signature, cancel_signature,
    closing_signature, assets_paid, failure_reason, last_index_error, fulfilled_at,
    cancelled_at, created_by, initiated_by_key_id, created_at, updated_at, last_checked_at,
    mechanism, intermediate_mint, intermediate_amount, next_check_at, provider_state_observed`,
  earn_wallet_transactions: `
    id, organization_id, project_id, environment, status, provider, strategy_id,
    custody_wallet_id, fee_mode, operation_only, direction, owner_address, vault_address,
    strategy_reference, token_mint, share_mint, label, position_id, denomination,
    amount_requested, min_shares_out, creates_share_account, fee_payer, share_ata_rent_funder,
    unsigned_transaction, last_valid_block_height, movement_id, consumed_at, created_by,
    initiated_by_key_id, created_at, updated_at`,
  earn_wallet_withdrawal_request_transactions: `
    id, organization_id, project_id, environment, status, provider, position_id,
    withdrawal_request_id, custody_wallet_id, strategy_id, fee_mode, operation_only, action,
    owner_address, vault_address, token_mint, share_mint, request_address, mechanism, shares,
    quoted_assets, share_decimals, asset_decimals, intermediate_mint, intermediate_amount,
    discount_bps, maturity_timestamp, deadline_timestamp, fee_payer, unsigned_transaction,
    last_valid_block_height, consumed_action_id, consumed_attempt_id, consumed_at,
    release_finalized_at, release_absence_observed_at, created_by, initiated_by_key_id,
    created_at, updated_at, position_owner_address`,
  helius_rings_connections: `
    id, organization_id, project_id, name, provider, provider_credential_id,
    provider_credential_scope_key, network, status, is_default, allow_insecure_http,
    display_metadata, last_check_status, last_check_at, last_check_failure_code, activated_at,
    deactivated_at, created_by, created_at, updated_at`,
  helius_rings_events: `
    id, operation_id, kind, payload, created_at`,
  helius_rings_operations: `
    id, organization_id, project_id, wallet_id, op_type, state, asset_mint, amount_raw,
    from_addr, to_addr, zone_id, transfer_mode, intent_key, proof_source, proof_ref,
    outer_tx_signature, photon_indexed_at, failure_code, failure_message, retryable,
    retry_of_operation_id, timelock_unlock_at, created_at, updated_at, signed_transaction,
    last_valid_block_height, submission_started_at, input_notes, ring_program_id,
    rings_connection_id, initiated_by_key_id`,
  helius_rings_project_rings: `
    id, organization_id, project_id, name, ring_program_id, status, auditor_public_key,
    lookup_table_address, failure_code, failure_message, created_at, updated_at`,
  helius_rings_runtime_health: `
    project_id, component, status, observed_at, detail`,
  helius_rings_timelocks: `
    operation_id, unlock_at, released_at, beneficiary_addr`,
  helius_rings_wallets: `
    id, organization_id, project_id, sdp_wallet_id, name, network, status, shielded_address,
    sync_cursor, material_tag, created_at, updated_at, custody_wallet_id, owner_address,
    last_indexed_slot`,
  helius_rings_zones: `
    id, wallet_id, name, kind, created_at`,
  issued_tokens: `
    id, project_id, organization_id, mint_address, mint_authority, freeze_authority, name,
    symbol, decimals, description, uri, image_url, total_supply_cached,
    total_supply_updated_at, max_supply, is_mintable, freeze_authority_enabled,
    allowlist_enabled, status, deployed_at, created_by, created_at, updated_at, template,
    abl_list_address, signing_wallet_id, metadata_authority, signing_custody_wallet_id`,
  kyc_wallets: `
    id, organization_id, project_id, wallet_address, network, counterparty_id, kyc_status,
    kyc_provider, provider_ref, verified_at, created_by, created_at, updated_at,
    status_changed_at`,
  operation_attempts: `
    id, operation_id, organization_id, project_id, environment, status, action_id,
    action_version, principal, build_ref, signed_transaction, signature,
    last_valid_block_height, dispatch_started_at, execution_requested_at, audit_intent_id,
    observation_only, proposal_binding, resource_ref, created_at, first_execution_claimed_at`,
  payment_recurring_payment_activation_attempts: `
    id, organization_id, project_id, recurring_payment_id, status, stage,
    plan_creation_signature, authorization_signature, error, metadata, created_at, updated_at,
    idempotency_key, authorization_setup_signature, last_valid_block_height, revoke_fence`,
  payment_recurring_payment_lifecycle_attempts: `
    id, organization_id, project_id, recurring_payment_id, operation, status, stage,
    signature, error, metadata, created_at, updated_at, idempotency_key,
    last_valid_block_height`,
  payment_recurring_payment_update_attempts: `
    id, organization_id, project_id, recurring_payment_id, mode, status, stage, old_plan_id,
    old_subscription_id, new_plan_id, new_subscription_id, plan_update_signature,
    plan_creation_signature, authorization_setup_signature, authorization_signature,
    old_cancel_signature, changed_fields, before_values, after_values, error, created_by,
    created_at, updated_at, new_source_custody_wallet_id, idempotency_key,
    idempotency_fingerprint, previous_activator, last_valid_block_height, revoke_fence`,
  payment_recurring_payment_update_events: `
    id, organization_id, project_id, recurring_payment_id, attempt_id, changed_fields,
    before_values, after_values, created_by, created_at`,
  payment_recurring_payments: `
    id, organization_id, project_id, source_wallet_id, source_address, counterparty_id,
    counterparty_account_id, destination_address, destination_token_account, token, amount,
    period_hours, first_collection_at, next_collection_due_at, plan_id, subscription_id,
    plan_pda, plan_created_at, plan_creation_signature, subscription_pda,
    subscription_authority_address, authorization_signature, status, metadata_uri, created_by,
    created_at, updated_at, source_custody_wallet_id, idempotency_key,
    idempotency_fingerprint, activated_by_api_key_id, activated_by_user_id, paused_reason,
    failed_collection_attempts, lease_id`,
  payment_subscription_authority_revocations: `
    id, organization_id, project_id, environment, custody_wallet_id, wallet_address,
    token_mint, subscription_authority_address, status, lease_id, signature,
    last_valid_block_height, error, created_at, updated_at`,
  payment_transfer_batch_retries: `
    id, batch_id, organization_id, project_id, idempotency_key, idempotency_fingerprint,
    initiated_by_key_id, recipient_ids, superseded_transfer_ids, status, created_at`,
  payment_transfer_batches: `
    id, organization_id, project_id, external_id, source_wallet_id, source_address, token,
    status, total_amount, recipient_count, transaction_count, error, initiated_by_key_id,
    created_at, updated_at, idempotency_key, idempotency_fingerprint, source_custody_wallet_id`,
  payment_transfer_recipients: `
    id, batch_id, organization_id, project_id, transfer_id, external_id, counterparty_id,
    counterparty_account_id, destination_address, amount, status, error, created_at,
    updated_at, attempt_last_valid_block_height, attempt_id`,
  payment_transfers: `
    id, organization_id, project_id, wallet_id, source_address, destination_address, token,
    amount, memo, type, direction, status, signature, serialized_tx, slot, block_time, fee,
    error, initiated_by_key_id, created_at, updated_at, counterparty_id, provider,
    provider_reference, delivery_mode, fiat_currency, fiat_amount, provider_data,
    idempotency_key, idempotency_fingerprint, ramps_memo, finalization_last_polled_at,
    confirmed_at, signed_transaction, last_valid_block_height, submission_started_at,
    custody_wallet_id, provider_observed_at, provider_status_last_polled_at, audit_intent_id,
    initiated_by_principal`,
  private_channel_deposits: `
    id, organization_id, project_id, instance_id, wallet_id, depositor, recipient, mint,
    amount, status, signature, settlement_ref, failure_reason, context, created_at,
    updated_at, idempotency_key, idempotency_fingerprint`,
  private_channel_instances: `
    id, organization_id, project_id, gateway_url, chain_rpc_url, escrow_program_id,
    withdraw_program_id, escrow_instance_addr, auth_url, is_active, created_by, created_at,
    updated_at, draining_at, draining_token`,
  private_channel_memberships: `
    id, channel_id, private_channel_user_id, added_by, added_at`,
  private_channel_settlement_observations: `
    signature, instruction_index, intent_kind, intent_id, destination, mint, amount,
    block_time, observed_at`,
  private_channel_transfers: `
    id, organization_id, project_id, instance_id, channel_id, sender_private_channel_user_id,
    recipient_private_channel_user_id, sender_wallet_id, recipient_verified_wallet_id, sender,
    recipient, mint, amount, status, signature, failure_reason, created_at, updated_at,
    idempotency_key, idempotency_fingerprint`,
  private_channel_users: `
    id, organization_id, project_id, user_id, spc_user_id, spc_username,
    spc_credential_ciphertext, invited_by, invite_token, invited_at, accepted_at, created_at,
    updated_at, instance_id, name, is_default, disabled_at, created_by, provisioned_at`,
  private_channel_verified_wallets: `
    id, organization_id, project_id, user_id, instance_id, wallet_id, pubkey, verified_at,
    created_at, updated_at`,
  private_channel_wallet_revocations: `
    id, organization_id, project_id, user_id, instance_id, wallet_id, pubkey, created_at,
    updated_at`,
  private_channel_withdrawals: `
    id, organization_id, project_id, instance_id, wallet_id, owner, destination, mint, amount,
    status, signature, settlement_ref, failure_reason, context, created_at, updated_at,
    idempotency_key, idempotency_fingerprint`,
  private_channels: `
    id, organization_id, project_id, instance_id, name, description, is_default, status,
    created_at, updated_at`,
  ramp_webhook_events: `
    id, provider, environment, payload, status, attempts, last_error, created_at, updated_at,
    parked_app_revision, terminal, raw_body, provider_event_id, apply_outcome, discharged_at`,
  sponsorship_budget_policies: `
    id, network, scope_type, scope_id, enabled, per_transaction_lamports, hourly_lamports,
    daily_lamports, version, updated_by, update_reason, created_at, updated_at`,
  wallet_asset_enrollments: `
    id, organization_id, project_id, kyc_wallet_id, token_id, status, review_mode, created_by,
    created_at, revoked_at`,
} as const satisfies Record<string, string>;

/** Select the original columns, including from aliased joins and UPDATE FROM. */
export function rowColumns(table: keyof typeof projections, alias: string = table): string {
  if (!/^[a-z_]+$/.test(alias)) throw new Error("Invalid SQL table alias");
  return projections[table]
    .trim()
    .split(/,\s*/)
    .map((column) => `${alias}.${column}`)
    .join(", ");
}
