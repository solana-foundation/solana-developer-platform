#!/usr/bin/env bash
# Validates a backoffice-mainnet-access.yml dispatch and composes the backoffice-ops args.
# Anything written here can reach the public run summary. Keep inputs free of personal details.
set -euo pipefail

[[ "${TARGET}" == "prod" || "${TARGET}" == "stage" ]] || { echo 'Invalid target.' >&2; exit 1; }
[[ "${OPERATOR}" =~ ^[A-Za-z0-9-]{1,39}$ ]] || { echo 'Invalid operator.' >&2; exit 1; }
release_sha="${RELEASE_SHA:-}"
timestamp_table="${TIMESTAMP_TABLE:-}"
if [[ -n "${timestamp_table}" && "${ACTION}" != timestamp-* ]]; then
  echo 'Only timestamp mirror commands accept a table.' >&2; exit 1
fi

case "${ACTION}" in
  status|reset|set-country)
    [[ -z "${release_sha}" ]] || { echo 'Mainnet access does not accept a release SHA.' >&2; exit 1; }
    [[ "${ORGANIZATION_ID}" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo 'Invalid organization id.' >&2; exit 1; }
    args=(mainnet-access "${ACTION}" --organization-id "${ORGANIZATION_ID}")
    if [[ "${ACTION}" == "set-country" ]]; then
      [[ "${COUNTRY}" =~ ^[A-Za-z]{2}$ ]] || { echo 'set-country needs a two-letter country code.' >&2; exit 1; }
      args+=(--country "${COUNTRY}")
    elif [[ -n "${COUNTRY}" ]]; then
      echo 'Only set-country accepts a country.' >&2; exit 1
    fi
    if [[ "${ACTION}" != "status" ]]; then
      # The Cloud Run args transport uses | delimiters. Exclude delimiters,
      # shell substitution, quotes and control characters from operator text.
      text_re='^[A-Za-z0-9][A-Za-z0-9 ._,:;/#()-]{3,199}$'
      [[ "${REASON}" =~ ${text_re} ]] || { echo 'Reason must be 4-200 safe printable characters.' >&2; exit 1; }
      [[ "${TICKET}" =~ ^[A-Z]{2,6}-[0-9]{1,6}$ ]] || { echo 'A Linear ticket is required.' >&2; exit 1; }
      args+=(--operator "github:${OPERATOR}" --reason "${REASON}" --ticket "${TICKET}")
    fi
    ;;
  payment-expiry-check|payment-expiry-backfill|timestamp-check|timestamp-backfill)
    [[ "${release_sha}" =~ ^[0-9a-f]{40}$ ]] || { echo 'Timestamp maintenance requires the reviewed 40-character release SHA.' >&2; exit 1; }
    if [[ -n "${ORGANIZATION_ID}${COUNTRY}${REASON}${TICKET}" ]]; then
      echo 'Leave the mainnet access fields blank for timestamp maintenance.' >&2; exit 1
    fi
    if [[ "${ACTION}" == timestamp-* ]]; then
      # The deployed release owns the table allowlist. Keep delimiters, flags
      # and control characters out of the args transport and public summary.
      [[ "${timestamp_table}" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || { echo 'Invalid timestamp table.' >&2; exit 1; }
      args=(timestamp-mirrors "${ACTION#timestamp-}" "${timestamp_table}")
    else
      args=(payment-request-expiry "${ACTION#payment-expiry-}")
    fi
    ;;
  *) echo 'Invalid action.' >&2; exit 1 ;;
esac

joined="$(IFS='|'; echo "${args[*]}")"
echo "args=${joined}" >> "${GITHUB_OUTPUT}"
gated=false
if [[ "${TARGET}" == "prod" && "${ACTION}" != "status" ]]; then gated=true; fi
echo "gated=${gated}" >> "${GITHUB_OUTPUT}"
echo "release_sha=${release_sha}" >> "${GITHUB_OUTPUT}"
printf 'Target: %s\n\n    backoffice-ops %s\n' "${TARGET}" "${args[*]}" >> "${GITHUB_STEP_SUMMARY}"
if [[ -n "${release_sha}" ]]; then
  printf '\nReviewed release: %s\n' "${release_sha}" >> "${GITHUB_STEP_SUMMARY}"
fi
if [[ "${gated}" == "true" ]]; then
  echo 'This production operation waits for release-production approval.' >> "${GITHUB_STEP_SUMMARY}"
fi
