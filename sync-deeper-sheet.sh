#!/bin/bash
# Append Deeper signup / verification / sign-in events to the live Google Sheet.
# Runs on a host crontab every 15 min + can be triggered manually. Idempotent (acks only after append).
SECRET='deeper-sync-local'
SHEET_ID='1ZX_DN-RPIh-1G5zNu57CdwwYRTAFNDHa37DxM4BiMtg'
COMPOSIO="$HOME/.local/bin/composio"
PY=/usr/bin/python3
API=http://localhost:8844

ROWS=$($PY - <<PYEOF
import json, urllib.request
req = urllib.request.Request('$API/internal/sync-queue')
req.add_header('x-sync-secret', '$SECRET')
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        print(json.dumps(json.load(r).get('rows', [])))
except Exception:
    print('[]')
PYEOF
)

COUNT=$($PY -c "import json,sys; print(len(json.loads(sys.argv[1])))" "$ROWS")
if [ "$COUNT" = "0" ]; then exit 0; fi

NEXT=$($COMPOSIO execute GOOGLESHEETS_BATCH_GET -d "{\"spreadsheet_id\": \"$SHEET_ID\", \"ranges\": [\"Sheet1!A1:E500\"]}" 2>/dev/null | $PY -c "
import json, sys
try:
    d = json.load(sys.stdin)
    vals = d.get('data', {}).get('valueRanges', [{}])[0].get('values', [])
    print(len(vals) + 1)
except Exception:
    print(1)
")

VALUES=$($PY - "$ROWS" <<'PYEOF'
import json, sys
rows = json.loads(sys.argv[1])
out, ids = [], []
for r in rows:
    ids.append(r['id'])
    out.append([
        r['email'],
        r['event'].replace('_', ' ').title(),
        r['status'].title(),
        r['created_at'],
        r.get('name') or '',
        '',
    ])
print(json.dumps({'values': out, 'ids': ids}))
PYEOF
)

IDS=$($PY -c "import json,sys; print(json.dumps(json.loads(sys.argv[1])['ids']))" "$VALUES")
VALS=$($PY -c "import json,sys; print(json.dumps(json.loads(sys.argv[1])['values']))" "$VALUES")

if [ "$COUNT" != "0" ] && [ "$(echo "$VALS" | $PY -c "import json,sys; print(len(json.load(sys.stdin)))")" != "0" ]; then
  $COMPOSIO execute GOOGLESHEETS_UPDATE_VALUES_BATCH -d "{\"spreadsheet_id\": \"$SHEET_ID\", \"valueInputOption\": \"RAW\", \"data\": [{\"range\": \"Sheet1!A$NEXT\", \"values\": $VALS}]}" > /dev/null 2>&1
  $PY - "$IDS" <<'PYEOF'
import json, sys, urllib.request
ids = json.loads(sys.argv[1])
req = urllib.request.Request('http://localhost:8844/internal/sync-queue/ack', method='POST')
req.add_header('Content-Type', 'application/json')
req.add_header('x-sync-secret', 'deeper-sync-local')
urllib.request.urlopen(req, data=json.dumps({'ids': ids}).encode(), timeout=10)
PYEOF
fi
