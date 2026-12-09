# Santa Akter — 24-hour WhatsApp QR session server

Node.js + Express + Baileys + Supabase deployment for Render.

## Important behavior

- The **shareable session page** is valid for 24 hours.
- WhatsApp pairing QR codes are temporary and may rotate/expire much sooner than 24 hours. The page polls the server and displays the current QR when Baileys emits one.
- A QR scan links a WhatsApp companion device. Only use accounts you own or are explicitly authorized to manage.
- Baileys is an unofficial WhatsApp Web client library, not the official WhatsApp Business Platform. Use may be affected by WhatsApp changes or terms.

## 1. Supabase

1. Create a Supabase project.
2. Open SQL Editor and run `supabase.sql`.
3. Copy Project URL and `service_role` key from Project Settings → API.
4. Keep the service-role key only in Render environment variables. Never put it in browser code or commit it.

## 2. GitHub

Upload these project files to the root of your repository:
- `server.js`
- `package.json`
- `render.yaml`
- `supabase.sql`
- `.gitignore`
- `.env.example`
- `README.md`

Do not upload `.env`, `auth_sessions/`, or WhatsApp credential files.

## 3. Render

Create a **Web Service** from the GitHub repository. You can use the settings in `render.yaml`, or enter:
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/health`

The Blueprint requests a paid Starter service and a 1 GB persistent disk mounted at `/var/data`. Baileys credentials are stored in `/var/data/auth_sessions`. Do not use an ephemeral filesystem for linked-device credentials. Render supplies `PORT` automatically; do not add a fixed `PORT` value.

Set these environment variables in Render (the Blueprint marks secrets/URL values as needing manual entry):
- `BASE_URL`: your actual Render URL, e.g. `https://santa-akter-qr-server.onrender.com`
- `ADMIN_SECRET_KEY`: a random secret of at least 32 characters
- `SUPABASE_URL`: your Supabase project URL
- `SUPABASE_SERVICE_ROLE_KEY`: your Supabase service-role key

`PORT` is provided by Render. `AUTH_BASE_DIR` is set by the Blueprint to `/var/data/auth_sessions`.

## 4. Create a new 24-hour session

Send a POST request to `/api/create-24h-qr` with header `x-admin-secret` and JSON body:

```bash
curl -X POST "$BASE_URL/api/create-24h-qr" \
  -H "Content-Type: application/json" \
  -H "x-admin-secret: YOUR_ADMIN_SECRET" \
  -d '{"userName":"Santa Akter"}'
```

The response contains `liveQrPageUrl`. Treat it as a secret bearer link: anyone with the link can view the pairing QR while it is pending.

## Security notes

- Use HTTPS only.
- Do not expose the service-role key or admin secret.
- Protect the QR page URL; anyone who obtains it may be able to pair a device while the QR is active.
- This starter does not implement user accounts, audit logs, multi-instance locking, or automated deletion of old auth directories. Keep a single Render instance and review access logs.
- The app has basic rate limiting and HTML escaping, but it is not a substitute for a security review before public production use.
