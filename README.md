# Pani Alarm — server

Zero-dependency Node.js backend. `node server.js` (PORT env or 3000).
Data file: `db.json` (created on first run — back it up, see the guide).
Deploy free: Render (render.yaml included) or any Node host.

Closed-app push (FCM, server v1.3.0): set one of these env vars so the
server can send alarms to closed apps (see
`../files/pani-alarm-fcm-setup-guide.md`):
- `FCM_SERVICE_ACCOUNT=/path/to/serviceAccountKey.json`, or
- `FCM_SERVICE_ACCOUNT_JSON='{"project_id":...,"client_email":...,"private_key":...}'`
Without them the server still works by polling and `/api/alarm` answers
`fcm.configured=false`. The key NEVER goes in the APK.
Test only: `node ../qa/fcm-server-test.js` (mock Firebase, 26 checks) and
`node ../qa/delivered-delete-test.js` (Delivered / Clear All / Delete, 29 checks, no Firebase needed).
Delivered / Clear All / Delete (server v1.3.0): the v1.4 APK already calls
`POST /api/booking/delivered`, `POST /api/booking/clear-all-delivered` and
`POST /api/customer/delete` — these endpoints now exist, so in Server Mode
the admin's Delivered / Clear All / Remove taps act on the server, not
just on his own phone. Redeploy this file for it to take effect.
