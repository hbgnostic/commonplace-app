#!/usr/bin/env bash
# Build and deploy Commonplace to Cloud Run, with MySQL on Cloud SQL.
#
# Settings come from the environment:
#   GCP_PROJECT        Google Cloud project id                      (required)
#   CLOUD_SQL_INSTANCE Cloud SQL instance name in that project      (required)
#   REGION             Cloud Run and Cloud SQL region               (default us-central1)
#   SERVICE            Cloud Run service name                       (default commonplace)
#   PAYMENTS_STORAGE_URL  BRC-100 storage server for the wallet that receives storage
#                      payments (optional; leave unset to turn buying off)
#   BLOCK_HEADERS_URL  block-header service for checking payments (required with PAYMENTS_STORAGE_URL)
#
# One-time setup before the first deploy:
#   - a database `commonplace` on the instance, with a user `commonplace_app` limited to it
#     (SELECT, INSERT, UPDATE, DELETE, CREATE on commonplace.*);
#   - secrets `commonplace-db-password` (that user's password) and `commonplace-server-key`
#     (the server's private key as hex; with buying on, it is also the receiving wallet's key);
#   - a service account `commonplace-run` with roles/cloudsql.client, able to read those two
#     secrets and nothing else.
# If the storage server charges unknown identities per request, put the server key's identity on
# its free list first.
#
# Free allowance and pack size/price: COMMONPLACE_FREE_MB / _PACK_MB / _PACK_SATS (defaults
# 10 MB, 100 MB, 3,000,000 sats; change them with --update-env-vars).
#
# Safe to re-run: a plain redeploy keeps the service account, secrets and settings.
set -euo pipefail
P=${GCP_PROJECT:?set GCP_PROJECT}
INSTANCE=${CLOUD_SQL_INSTANCE:?set CLOUD_SQL_INSTANCE}
REGION=${REGION:-us-central1}
SERVICE=${SERVICE:-commonplace}
SA=commonplace-run@$P.iam.gserviceaccount.com
SQL=$P:$REGION:$INSTANCE
IMAGE=gcr.io/$P/$SERVICE
cd "$(dirname "$0")/.."

ENV_VARS="MYSQL_USER=commonplace_app,MYSQL_DATABASE=commonplace,CLOUD_SQL_CONNECTION_NAME=$SQL,CHAIN=main"
if [ -n "${PAYMENTS_STORAGE_URL:-}" ]; then
  : "${BLOCK_HEADERS_URL:?set BLOCK_HEADERS_URL when PAYMENTS_STORAGE_URL is set}"
  ENV_VARS="$ENV_VARS,COMMONPLACE_PAYMENTS_STORAGE_URL=$PAYMENTS_STORAGE_URL,BLOCK_HEADERS_URL=$BLOCK_HEADERS_URL"
fi

gcloud builds submit --project "$P" --tag "$IMAGE" .

gcloud run deploy "$SERVICE" --project "$P" --region "$REGION" --image "$IMAGE" \
  --service-account "$SA" \
  --add-cloudsql-instances "$SQL" \
  --update-env-vars "$ENV_VARS" \
  --update-secrets MYSQL_PASSWORD=commonplace-db-password:latest,COMMONPLACE_SERVER_KEY=commonplace-server-key:latest \
  --min-instances 0 --max-instances 2 --memory 1Gi --cpu-boost \
  --allow-unauthenticated

# Don't keep Cloud Run's request logs (they include each visitor's IP) for this service.
# Startup and error lines from the app itself are still logged.
FILTER="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$SERVICE\" AND log_name=\"projects/$P/logs/run.googleapis.com%2Frequests\""
if ! gcloud logging sinks describe _Default --project "$P" --format="value(exclusions[].name)" | grep -q "$SERVICE-requests"; then
  gcloud logging sinks update _Default --project "$P" --add-exclusion="name=$SERVICE-requests,filter=$FILTER"
fi

URL=$(gcloud run services describe "$SERVICE" --project "$P" --region "$REGION" --format="value(status.url)")
echo
echo "page:          $(curl -s -o /dev/null -w '%{http_code}' "$URL/")   (want 200)"
echo "unsigned api:  $(curl -s -o /dev/null -w '%{http_code}' "$URL/api/blobs")   (want 401)"
echo "traffic:       $(gcloud run services describe "$SERVICE" --project "$P" --region "$REGION" --format='value(status.traffic)')"
echo "$URL"
