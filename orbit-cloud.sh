#!/usr/bin/env bash
# Deploy Orbit to Google Cloud Run and manage who can use it.
# Run this in Google Cloud Shell (https://shell.cloud.google.com), inside the orbit folder.
#
#   ./orbit-cloud.sh deploy          first time: puts Orbit online
#   ./orbit-cloud.sh add NAME        give someone full access too (prints their code)
#   ./orbit-cloud.sh remove NAME     take their full access away
#   ./orbit-cloud.sh list            show who has full access
#
# The site is public: anyone can use the map, public cams and satellites.
# Full access (turning a phone into a camera) needs an owner code.
#   ./orbit-cloud.sh url             show the website address
#
# Optional: WINDY_API_KEY=yourkey ./orbit-cloud.sh deploy   adds India + many more countries
set -euo pipefail

SERVICE=orbit
REGION="${REGION:-us-central1}"

gen_code() { head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 12; }

env_value() {
  gcloud run services describe "$SERVICE" --region "$REGION" --format=json 2>/dev/null |
    python3 -c "import json,sys
try: env=json.load(sys.stdin)['spec']['template']['spec']['containers'][0].get('env',[])
except Exception: env=[]
print(next((e.get('value','') for e in env if e['name']=='$1'),''))"
}
current_members() { env_value ORBIT_MEMBERS; }

set_members() {
  # "^@^" tells gcloud to split variables on @ instead of commas (the list contains commas).
  gcloud run services update "$SERVICE" --region "$REGION" --quiet \
    --update-env-vars "^@^ORBIT_MEMBERS=$1" >/dev/null
}

case "${1:-}" in
  deploy)
    PROJECT=$(gcloud config get-value project 2>/dev/null)
    if [ -z "$PROJECT" ]; then
      echo "Pick a Google Cloud project first:  gcloud config set project YOUR_PROJECT_ID"
      exit 1
    fi
    echo "Deploying Orbit to project $PROJECT ($REGION)…"
    gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com --quiet
    OWNER_CODE=$(gen_code)
    SECRET="$(env_value ORBIT_SECRET || true)"
    [ -z "$SECRET" ] && SECRET=$(head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')
    MEMBERS="$(current_members || true)"
    [ -z "$MEMBERS" ] && MEMBERS="me:$OWNER_CODE" || OWNER_CODE=""
    # max-instances=1: live camera connections are kept in memory, so everyone must reach the same server.
    gcloud run deploy "$SERVICE" --source . --region "$REGION" --quiet \
      --allow-unauthenticated \
      --max-instances 1 --timeout 3600 --session-affinity \
      --memory 512Mi \
      --set-env-vars "^@^ORBIT_MEMBERS=$MEMBERS@ORBIT_SECRET=$SECRET@TRUST_PROXY=1@WINDY_API_KEY=${WINDY_API_KEY:-$(env_value WINDY_API_KEY || true)}"
    URL=$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')
    echo
    echo "🪐 Orbit is online: $URL"
    echo "Anyone can open it. Sign in (top right) for full access."
    [ -n "$OWNER_CODE" ] && echo "🔑 Your owner code: $OWNER_CODE   (save it somewhere safe, don't share it)"
    ;;
  add)
    NAME="${2:?Usage: ./orbit-cloud.sh add NAME}"
    NAME=$(echo "$NAME" | tr -dc 'a-zA-Z0-9_-')
    MEMBERS="$(current_members)"
    if echo ",$MEMBERS," | grep -q ",$NAME:"; then echo "$NAME already has access."; exit 1; fi
    CODE=$(gen_code)
    set_members "${MEMBERS:+$MEMBERS,}$NAME:$CODE"
    URL=$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')
    echo "✅ $NAME now has full access."
    echo "Send them:  $URL   and their code:  $CODE"
    ;;
  remove)
    NAME="${2:?Usage: ./orbit-cloud.sh remove NAME}"
    MEMBERS="$(current_members)"
    NEW=$(echo "$MEMBERS" | tr ',' '\n' | grep -v "^$NAME:" | paste -sd, -)
    if [ "$NEW" = "$MEMBERS" ]; then echo "No one called $NAME has access."; exit 1; fi
    if [ -z "$NEW" ]; then echo "Can't remove the last person: then anyone could start cameras on your server."; exit 1; fi
    set_members "$NEW"
    echo "🚫 $NAME no longer has full access (signed out right away)."
    ;;
  list)
    current_members | tr ',' '\n' | cut -d: -f1 | sed 's/^/• /'
    ;;
  url)
    gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)'
    ;;
  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
