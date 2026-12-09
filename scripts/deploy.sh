#!/usr/bin/env bash
# Deploy Time Tracker as NEW Cloud Run services (never touches existing services, jobs or schedulers).
#
#   scripts/deploy.sh            # build + deploy timetracker-api and timetracker-web
#   scripts/deploy.sh api        # only the API service
#   scripts/deploy.sh web        # only the IAP-protected web service
#
# Resources created (idempotent): service account timetracker@, its Firestore role, services
# timetracker-api (public; token auth in the app) and timetracker-web (IAP; domain:<allowedEmailDomain>).
# Project, region, database and domain come from the organization configuration (organization.json, see
# docs/organization-configuration.md); PROJECT, REGION and DOMAIN in the environment override them.
set -euo pipefail

ORG="$(cd "$(dirname "$0")" && pwd)/organization.py"
python3 "$ORG" check
PROJECT="${PROJECT:-$(python3 "$ORG" get gcp.project)}"
REGION="${REGION:-$(python3 "$ORG" get gcp.region us-central1)}"
DOMAIN="${DOMAIN:-$(python3 "$ORG" get allowedEmailDomain)}"
DATABASE="$(python3 "$ORG" get gcp.firestoreDatabase '(default)')"
SA="timetracker@${PROJECT}.iam.gserviceaccount.com"
NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WHAT="${1:-all}"

echo "== service account"
gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1 || \
  gcloud iam service-accounts create timetracker --project "$PROJECT" --display-name "Time Tracker (Cloud Run)"
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/datastore.user \
  --condition=None --quiet >/dev/null

echo "== build image"
TAG="$(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet || echo -dirty)"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/cloud-run-source-deploy/timetracker:${TAG}"
gcloud builds submit "$ROOT" --project "$PROJECT" --region "$REGION" --tag "$IMAGE" --quiet

COMMON=(--project "$PROJECT" --region "$REGION" --image "$IMAGE" --service-account "$SA"
        --memory 512Mi --cpu 1 --min-instances 0 --max-instances 4 --concurrency 40 --timeout 300 --quiet
        --update-secrets "TT_ANTHROPIC_API_KEY=timetracker-anthropic-api-key:latest,TT_STATE_SECRET=timetracker-state-secret:latest,TT_TOKEN_ENC_KEY=timetracker-token-enc-key:latest")
# Optional, once created (see docs/GO_LIVE.md): Google Calendar OAuth client, Slack signing secret.
EXTRA_SECRETS=()
gcloud secrets describe timetracker-google-oauth-client-id --project "$PROJECT" >/dev/null 2>&1 && \
  EXTRA_SECRETS+=(--update-secrets "TT_GOOGLE_CLIENT_ID=timetracker-google-oauth-client-id:latest,TT_GOOGLE_CLIENT_SECRET=timetracker-google-oauth-client-secret:latest")
gcloud secrets describe timetracker-slack-signing-secret --project "$PROJECT" >/dev/null 2>&1 && \
  EXTRA_SECRETS+=(--update-secrets "TT_SLACK_SIGNING_SECRET=timetracker-slack-signing-secret:latest")

if [[ "$WHAT" == all || "$WHAT" == api ]]; then
  echo "== timetracker-api"
  gcloud run deploy timetracker-api "${COMMON[@]}" ${EXTRA_SECRETS[@]+"${EXTRA_SECRETS[@]}"} --allow-unauthenticated \
    --set-env-vars "TT_STORE=firestore,TT_MODE=api,TT_ALLOWED_DOMAIN=${DOMAIN},TT_FIRESTORE_PROJECT=${PROJECT},TT_FIRESTORE_DATABASE=${DATABASE}"
  API_URL="$(gcloud run services describe timetracker-api --project "$PROJECT" --region "$REGION" --format 'value(status.url)')"
  gcloud run services update timetracker-api --project "$PROJECT" --region "$REGION" --quiet \
    --update-env-vars "TT_PUBLIC_BASE_URL=${API_URL}" >/dev/null
fi

if [[ "$WHAT" == all || "$WHAT" == web ]]; then
  echo "== timetracker-web (IAP)"
  gcloud services enable iap.googleapis.com --project "$PROJECT"
  API_URL="$(gcloud run services describe timetracker-api --project "$PROJECT" --region "$REGION" --format 'value(status.url)' 2>/dev/null || true)"
  gcloud beta run deploy timetracker-web "${COMMON[@]}" ${EXTRA_SECRETS[@]+"${EXTRA_SECRETS[@]}"} --no-allow-unauthenticated --iap \
    --set-env-vars "TT_STORE=firestore,TT_MODE=web,TT_ALLOWED_DOMAIN=${DOMAIN},TT_FIRESTORE_PROJECT=${PROJECT},TT_FIRESTORE_DATABASE=${DATABASE},TT_IAP_AUDIENCE=/projects/${NUMBER}/locations/${REGION}/services/timetracker-web,TT_PUBLIC_BASE_URL=${API_URL}"
  WEB_URL="$(gcloud run services describe timetracker-web --project "$PROJECT" --region "$REGION" --format 'value(status.url)')"
  gcloud run services update timetracker-web --project "$PROJECT" --region "$REGION" --quiet \
    --update-env-vars "TT_WEB_BASE_URL=${WEB_URL}" >/dev/null
  # IAP's service agent must be able to invoke the service; company accounts may pass IAP.
  gcloud beta services identity create --service iap.googleapis.com --project "$PROJECT" >/dev/null 2>&1 || true
  gcloud run services add-iam-policy-binding timetracker-web --project "$PROJECT" --region "$REGION" \
    --member "serviceAccount:service-${NUMBER}@gcp-sa-iap.iam.gserviceaccount.com" --role roles/run.invoker --quiet >/dev/null
  gcloud beta iap web add-iam-policy-binding --project "$PROJECT" --resource-type cloud-run --service timetracker-web \
    --region "$REGION" --member "domain:${DOMAIN}" --role roles/iap.httpsResourceAccessor --condition=None --quiet >/dev/null
  echo "web: $WEB_URL"
fi
echo "api: ${API_URL:-}"
