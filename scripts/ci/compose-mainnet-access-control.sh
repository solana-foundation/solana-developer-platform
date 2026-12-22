#!/usr/bin/env bash
# Validates a backoffice-mainnet-access.yml dispatch and composes the backoffice-ops args.
# Anything written here can reach the public run summary. Keep inputs free of personal details.
set -euo pipefail

[[ "${TARGET}" == "prod" || "${TARGET}" == "stage" ]] || { echo 'Invalid target.' >&2; exit 1; }
[[ "${OPERATOR}" =~ ^[A-Za-z0-9-]{1,39}$ ]] || { echo 'Invalid operator.' >&2; exit 1; }
release_sha="${RELEASE_SHA:-}"
earn_environment="${EARN_ENVIRONMENT:-}"
earn_scope="${EARN_SCOPE:-}"
pause_run_id="${PAUSE_RUN_ID:-}"
if [[ "${ACTION}" != pause && "${ACTION}" != resume && -n "${earn_environment}${earn_scope}${pause_run_id}" ]]; then
  echo 'Only Earn actions accept Earn fields.' >&2; exit 1
fi
# Cloud Run transports arguments separated by |. Keep reasons on one line.
text_re='^[A-Za-z0-9][A-Za-z0-9 ._,:;/#()-]{3,199}$'

case "${ACTION}" in
  status|reset|set-country)
    [[ -z "${release_sha}" ]] || { echo 'Only payment expiry operations accept a release SHA.' >&2; exit 1; }
    [[ "${ORGANIZATION_ID}" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo 'Invalid organization id.' >&2; exit 1; }
    args=(mainnet-access "${ACTION}" --organization-id "${ORGANIZATION_ID}")
    if [[ "${ACTION}" == "set-country" ]]; then
      [[ "${COUNTRY}" =~ ^[A-Za-z]{2}$ ]] || { echo 'set-country needs a two-letter country code.' >&2; exit 1; }
      args+=(--country "${COUNTRY}")
    elif [[ -n "${COUNTRY}" ]]; then
      echo 'Only set-country accepts a country.' >&2; exit 1
    fi
    if [[ "${ACTION}" != "status" ]]; then
      [[ "${REASON}" =~ ${text_re} ]] || { echo 'Reason must be 4-200 safe printable characters.' >&2; exit 1; }
      [[ "${TICKET}" =~ ^[A-Z]{2,6}-[0-9]{1,6}$ ]] || { echo 'A Linear ticket is required.' >&2; exit 1; }
      args+=(--operator "github:${OPERATOR}" --reason "${REASON}" --ticket "${TICKET}")
    fi
    ;;
  pause|resume)
    if [[ -n "${ORGANIZATION_ID}${COUNTRY}${TICKET}${release_sha}" ]]; then
      echo 'Leave unrelated fields blank for Earn actions.' >&2; exit 1
    fi
    [[ "${earn_environment}" == sandbox || "${earn_environment}" == production ]] || { echo 'Select the Earn environment.' >&2; exit 1; }
    [[ "${earn_scope}" =~ ^[a-z0-9][a-z0-9_-]{0,80}$ ]] || { echo 'Enter a strategy or provider ID.' >&2; exit 1; }
    [[ "${REASON}" =~ ${text_re} ]] || { echo 'Reason must be 4-200 safe printable characters.' >&2; exit 1; }
    [[ "${GITHUB_RUN_ID}" =~ ^[1-9][0-9]{0,19}$ ]] || { echo 'Invalid run ID.' >&2; exit 1; }
    args=(earn-strategy "${ACTION}" --environment "${earn_environment}" --scope "${earn_scope}"
          --operator "github:${OPERATOR}" --reason "${REASON}" --run-id "${GITHUB_RUN_ID}")
    if [[ "${ACTION}" == resume ]]; then
      [[ "${pause_run_id}" =~ ^[1-9][0-9]{0,19}$ ]] || { echo 'Resume requires the original pause run ID.' >&2; exit 1; }
      args+=(--pause-run-id "${pause_run_id}")
    elif [[ -n "${pause_run_id}" ]]; then
      echo 'Only resume accepts a pause run ID.' >&2; exit 1
    fi
    ;;
  payment-expiry-check|payment-expiry-backfill)
    [[ "${release_sha}" =~ ^[0-9a-f]{40}$ ]] || { echo 'Payment expiry operations require the reviewed 40-character release SHA.' >&2; exit 1; }
    if [[ -n "${ORGANIZATION_ID}${COUNTRY}${REASON}${TICKET}" ]]; then
      echo 'Leave the mainnet access fields blank for payment expiry operations.' >&2; exit 1
    fi
    args=(payment-request-expiry "${ACTION#payment-expiry-}")
    ;;
  terms-notice-check|terms-notice-send)
    if [[ -n "${ORGANIZATION_ID}${COUNTRY}${REASON}${TICKET}${release_sha}" ]]; then
      echo 'Leave the other fields blank for the terms notice.' >&2; exit 1
    fi
    args=(terms-notice "${ACTION#terms-notice-}")
    ;;
  *) echo 'Invalid action.' >&2; exit 1 ;;
esac

joined="$(IFS='|'; echo "${args[*]}")"
echo "args=${joined}" >> "${GITHUB_OUTPUT}"
gated=false
if [[ "${TARGET}" == "prod" && "${ACTION}" != "status" && "${ACTION}" != "terms-notice-check" ]]; then gated=true; fi
echo "gated=${gated}" >> "${GITHUB_OUTPUT}"
echo "release_sha=${release_sha}" >> "${GITHUB_OUTPUT}"
printf 'Target: %s\n\n    backoffice-ops %s\n' "${TARGET}" "${args[*]}" >> "${GITHUB_STEP_SUMMARY}"
if [[ "${ACTION}" != status && -n "${REASON}" ]]; then
  printf '\n**Reason:** %s\n\n' "${REASON//_/\\_}" >> "${GITHUB_STEP_SUMMARY}"
fi
if [[ -n "${release_sha}" ]]; then
  printf '\nReviewed release: %s\n' "${release_sha}" >> "${GITHUB_STEP_SUMMARY}"
fi
if [[ "${gated}" == "true" ]]; then
  echo 'This production operation waits for release-production approval.' >> "${GITHUB_STEP_SUMMARY}"
fi
