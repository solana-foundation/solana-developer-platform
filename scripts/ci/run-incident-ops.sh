#!/usr/bin/env bash
# Executes an ops Cloud Run job (OPS_JOB: incident-ops or backoffice-ops) with a |-delimited
# args override. Shared by .github/workflows/incident-*.yml and backoffice-*.yml. Expects:
#   PROJECT_ID, REGION, OPS_JOB, MIGRATE_JOB, ARGS (validated by the caller)
set -euo pipefail

: "${PROJECT_ID:?}" "${REGION:?}" "${OPS_JOB:?}" "${MIGRATE_JOB:?}" "${ARGS:?}"

scope=(--region "${REGION}" --project "${PROJECT_ID}")

# Pin the ops job to the image whose migrations were last APPLIED, so the script
# always runs against the schema it was built for. The migrate job's configured
# image is updated before the migration runs, so after a failed migration it is
# ahead of the schema; sdp_schema_sha (set only after a successful run, prod only)
# names the applied commit, and images are tagged by that git sha.
image="$(gcloud run jobs describe "${MIGRATE_JOB}" "${scope[@]}" \
  --format 'value(spec.template.spec.template.spec.containers[0].image)')"
if [[ -z "${image}" ]]; then
  echo "Could not resolve the migrate job's image." >&2
  exit 1
fi
applied_sha="$(gcloud run jobs describe "${MIGRATE_JOB}" "${scope[@]}" \
  --format 'value(metadata.labels.sdp_schema_sha)')"

payment_expiry=false
if [[ "${ARGS}" == 'payment-request-expiry|check' || "${ARGS}" == 'payment-request-expiry|backfill' ]]; then
  payment_expiry=true
  : "${API_READY_URL:?}" "${RELEASE_SHA:?}"
  if [[ ! "${RELEASE_SHA}" =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Payment expiry operations require the reviewed release SHA.' >&2
    exit 1
  fi
  case "${OPS_JOB}" in
    sdp-prod-backoffice-ops)
      hold="$(gcloud run jobs describe "${MIGRATE_JOB}" "${scope[@]}" \
        --format 'value(metadata.labels.sdp_prod_hold)')"
      if [[ -n "${hold}" || "${applied_sha}" != "${RELEASE_SHA}" ]]; then
        echo 'Production must have applied the reviewed release and cleared its deploy hold.' >&2
        exit 1
      fi
      ;;
    sdp-stage-backoffice-ops) ;;
    *) echo 'Payment expiry operations require the backoffice-ops job.' >&2; exit 1 ;;
  esac

  base="${image%@*}"
  base="${base%:*}"
  reviewed_image="${base}:${RELEASE_SHA}"
  pinned_image="$(gcloud artifacts docker images describe "${reviewed_image}" \
    --project "${PROJECT_ID}" --format 'value(image_summary.fully_qualified_digest)')"
  if [[ "${pinned_image}" != "${base}@"* || ! "${pinned_image##*@}" =~ ^sha256:[0-9a-f]{64}$ ||
        ( "${image}" != "${reviewed_image}" && "${image}" != "${pinned_image}" ) ]]; then
    echo 'The migration job image does not match the reviewed release.' >&2
    exit 1
  fi

  if ! curl --fail --silent --show-error --max-time 10 "${API_READY_URL}" |
    jq -e --arg sha "${RELEASE_SHA}" '.status == "ready" and .commit == $sha' >/dev/null; then
    echo "The API is not serving the reviewed release ${RELEASE_SHA}." >&2
    exit 1
  fi
  image="${pinned_image}"
elif [[ "${applied_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  base="${image%@*}"
  base="${base%:*}"
  image="${base}:${applied_sha}"
elif [[ -n "${applied_sha}" ]]; then
  echo "Ignoring unexpected sdp_schema_sha '${applied_sha}'; using the migrate job's image." >&2
fi
current="$(gcloud run jobs describe "${OPS_JOB}" "${scope[@]}" \
  --format 'value(spec.template.spec.template.spec.containers[0].image)')"
if [[ "${current}" != "${image}" ]]; then
  gcloud run jobs update "${OPS_JOB}" "${scope[@]}" --image "${image}"
fi

if [[ "${payment_expiry}" == true ]]; then
  # A task retry can commit another set of batches under the same approval.
  # Cloud Run defaults an omitted maxRetries to 3, so require explicit zero.
  if ! max_retries="$(gcloud run jobs describe "${OPS_JOB}" "${scope[@]}" \
    --format 'value(spec.template.spec.template.spec.maxRetries)')" || [[ "${max_retries}" != 0 ]]; then
    echo "Payment expiry operations require maxRetries=0 on ${OPS_JOB}." >&2
    exit 1
  fi
fi

echo "Executing ${OPS_JOB}: ${ARGS//|/ }"
execute_status=0
execution="$(gcloud run jobs execute "${OPS_JOB}" "${scope[@]}" \
  --args "^|^${ARGS}" --wait --format 'value(metadata.name)')" || execute_status=$?

# Surface the script's JSON output (best effort: logs can lag or be unreadable
# to this service account; the execution link always works).
if [[ -n "${execution:-}" ]]; then
  echo "Execution: ${execution}"
  {
    printf '## %s\n\n' "${execution}"
    printf 'https://console.cloud.google.com/run/jobs/executions/details/%s/%s/logs?project=%s\n\n```\n' \
      "${REGION}" "${execution}" "${PROJECT_ID}"
  } >> "${GITHUB_STEP_SUMMARY}"
  sleep 10
  # The deploy SA reads logs only through the job-scoped log view (sdp-infra
  # grants roles/logging.viewAccessor on it, not project-wide logging.viewer),
  # so the read must name the view; without it this gets PERMISSION_DENIED.
  gcloud logging read \
    "resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${OPS_JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${execution}\"" \
    --project "${PROJECT_ID}" --bucket=_Default --location=global --view "${OPS_JOB}" \
    --limit 300 --order asc \
    --format 'value(textPayload)' >> "${GITHUB_STEP_SUMMARY}" || true
  printf '```\n' >> "${GITHUB_STEP_SUMMARY}"
fi

exit "${execute_status}"
