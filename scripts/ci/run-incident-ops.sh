#!/usr/bin/env bash
# Executes an ops Cloud Run job (OPS_JOB: incident-ops or backoffice-ops) with a |-delimited
# args override. Shared by .github/workflows/incident-*.yml and backoffice-*.yml. Expects:
#   PROJECT_ID, REGION, OPS_JOB, MIGRATE_JOB, ARGS (validated by the caller)
# and optionally SUMMARY_FIELDS: the comma-separated output fields the run summary may show.
set -euo pipefail

: "${PROJECT_ID:?}" "${REGION:?}" "${OPS_JOB:?}" "${MIGRATE_JOB:?}" "${ARGS:?}"

scope=(--region "${REGION}" --project "${PROJECT_ID}")

# A fresh dispatch fences an old command even if only its failed job is rerun.
# The separate Slack notification can be retried after a committed change.
if [[ "${ARGS}" == earn-strategy\|* && "${GITHUB_RUN_ATTEMPT}" != 1 ]]; then
  echo 'Dispatch a fresh Earn control run.' >&2
  exit 1
fi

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

if [[ "${payment_expiry}" == true || "${ARGS}" == earn-strategy\|* ]]; then
  # A task retry could repeat a committed change under the same approval.
  # Cloud Run defaults an omitted maxRetries to 3, so require explicit zero.
  if ! max_retries="$(gcloud run jobs describe "${OPS_JOB}" "${scope[@]}" \
    --format 'value(spec.template.spec.template.spec.maxRetries)')" || [[ "${max_retries}" != 0 ]]; then
    echo "These backoffice operations require maxRetries=0 on ${OPS_JOB}." >&2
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
  log_filter="resource.type=\"cloud_run_job\" AND resource.labels.job_name=\"${OPS_JOB}\" AND labels.\"run.googleapis.com/execution_name\"=\"${execution}\""
  log_scope=(--project "${PROJECT_ID}" --bucket=_Default --location=global --view "${OPS_JOB}"
    --limit 300 --order asc)
  if [[ -n "${SUMMARY_FIELDS:-}" ]]; then
    # The run summary is visible to anyone who can read the repository, so a
    # caller that names its fields publishes only those, and only scalar
    # values. Everything else stays in the execution's logs. Cloud Run stores
    # a one-line JSON object as jsonPayload; indented JSON arrives one line per
    # textPayload entry and is rejoined from its "{" line to its "}" line.
    gcloud logging read "${log_filter}" "${log_scope[@]}" --format json |
      jq -c --arg fields "${SUMMARY_FIELDS}" '
        ($fields | split(",")) as $keys
        | reduce (.[] | .jsonPayload // ((.textPayload // "") | sub("\\s+$"; ""))) as $entry
            ({out: [], buf: null};
              if ($entry | type) == "object" then .out += [$entry]
              elif .buf != null then
                .buf += [$entry]
                | if $entry == "}" then
                    .out += [.buf | join("\n") | try fromjson catch null] | .buf = null
                  else . end
              elif $entry == "{" then .buf = [$entry]
              else .out += [$entry | try fromjson catch null] end)
        | .out[]
        | select(type == "object")
        | with_entries(select((.key as $k | $keys | index($k)) and
            (.value | type | IN("string", "number", "boolean"))))
        | select(length > 0)' >> "${GITHUB_STEP_SUMMARY}" || true
  else
    gcloud logging read "${log_filter}" "${log_scope[@]}" \
      --format 'value(textPayload)' >> "${GITHUB_STEP_SUMMARY}" || true
  fi
  printf '```\n' >> "${GITHUB_STEP_SUMMARY}"
fi

exit "${execute_status}"
