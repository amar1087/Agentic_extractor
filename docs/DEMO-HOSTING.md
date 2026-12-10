# Hosting a tester demo on your own server

Everything runs on the machine that already runs Ollama. Testers get an
`https://` link through a Cloudflare Tunnel, so no router ports are opened and
Ollama and the database are never exposed to the internet.

```
tester ──https──▶ Cloudflare ──tunnel──▶ cloudflared ──▶ app:3000 ──▶ Ollama (host:11434)
                                                           └──▶ Postgres (internal only)
```

## 1. Check Ollama is reachable from Docker

- **Docker Desktop (Mac/Windows):** nothing to change. Docker Desktop forwards
  `host.docker.internal` to the Mac's own localhost, so the default Ollama app
  (listening on `127.0.0.1:11434`) is reachable and stays private. Once the app
  is running you can confirm with
  `docker compose -f docker-compose.demo.yml --env-file .env.demo exec app node -e "fetch('http://host.docker.internal:11434/api/tags').then(r=>r.text()).then(console.log)"`
  which should list your models. If it can't connect, set `OLLAMA_HOST=0.0.0.0`
  (`launchctl setenv OLLAMA_HOST 0.0.0.0`, restart Ollama) and keep the macOS
  firewall on so port 11434 isn't open to your network.
- **Linux:** Ollama listens on `127.0.0.1` by default, which containers can't
  reach. Bind it to the Docker bridge address only (usually `172.17.0.1`,
  check with `ip addr show docker0`):
  `sudo systemctl edit ollama` → add
  ```
  [Service]
  Environment="OLLAMA_HOST=172.17.0.1"
  ```
  then `sudo systemctl restart ollama` and set
  `LLM_BASE_URL=http://172.17.0.1:11434` in `.env.demo`. Avoid `0.0.0.0`, which
  exposes the unauthenticated Ollama API on every interface.

Pull the models once: `ollama pull qwen2.5:7b` and `ollama pull qwen2.5vl:7b`.

## 2. Configure

```bash
cp .env.demo.example .env.demo
openssl rand -hex 32   # run 3 times: DB_PASSWORD, JWT_SECRET, ENCRYPTION_KEY
```
Fill those in plus `SEED_ADMIN_PASSWORD` (yours, keep it private) and
`SEED_TESTER_PASSWORD` (the one you share with testers).

`DB_PASSWORD` is fixed the first time the database starts. If you change it
later, the app can no longer connect. Either put the old value back, or reset
the demo database with `docker compose -f docker-compose.demo.yml down -v`
(this deletes all demo data and uploads).

## 3. Start the app (local only, no tunnel yet)

```bash
docker compose -f docker-compose.demo.yml --env-file .env.demo up -d --build
docker compose -f docker-compose.demo.yml --env-file .env.demo logs -f app
```
Open http://127.0.0.1:3000, sign in, upload a file from `samples/`, and check
it extracts. Nothing is public at this point.

If a different app shows up instead, another program is using port 3000 on
this machine. Use `http://127.0.0.1:3000`, or set `HOST_PORT` in `.env.demo`
to a free port and run the `up -d` command again.

After changing anything in `.env.demo`, apply it with `up -d app` (a plain
`restart` keeps the old values).

## 4. Go public

**Quick tunnel (no account, link changes on restart):**
```bash
docker compose -f docker-compose.demo.yml --env-file .env.demo --profile quick up -d
docker compose -f docker-compose.demo.yml --env-file .env.demo logs tunnel-quick | grep trycloudflare
```
Put that link in `APP_URL` in `.env.demo` and run
`docker compose -f docker-compose.demo.yml --env-file .env.demo up -d app`
so links in review emails point at the demo instead of localhost. Do this
again whenever the link changes.

**Named tunnel (your domain on Cloudflare, stable link):** in the Cloudflare
dashboard → Zero Trust → Networks → Tunnels → Create tunnel (cloudflared),
add a public hostname pointing at `http://app:3000`, copy only the token
(the text after `--token`) into `TUNNEL_TOKEN`. Don't run the `docker run`
command Cloudflare shows: that container can't reach `app` and gives a 502.
Set `APP_URL` to that hostname, then
`docker compose ... --profile named up -d`.

## Mac notes

- Install Docker Desktop (Apple silicon build) if it isn't there yet.
- Run Ollama as the normal Mac app, not in Docker, so it uses the GPU.
- The demo is down whenever the Mac sleeps. While testers are using it, keep
  it awake (plugged in, and `caffeinate -dims` in a Terminal window, or
  System Settings → Battery → Options → "Prevent automatic sleeping when the
  display is off").

## 5. Stop or pause the demo

```bash
docker compose -f docker-compose.demo.yml --env-file .env.demo --profile quick --profile named stop
```
`stop` keeps the data. (`down -v` would delete the database and uploads.)

## Keeping it safe

- Share only the tester login (`SEED_TESTER_EMAIL`), never the admin one. It has
  the reviewer role: it can upload and review invoices but can't change
  settings, vendors, users or the mailbox.
- Failed sign-ins are limited to 10 per 15 minutes per IP and per email, and
  uploads to `INGEST_LIMIT_PER_HOUR` per user (default 30, 15 MB max each).
- Uploads are kept in the `demo_storage` volume. Check its size with
  `docker system df -v | grep demo_storage`; reset everything after a test
  round with `down -v` (deletes all demo data).
- Testers should upload the files in `samples/` or made-up invoices only, never real financial data.
- Gmail connection is not configured in this setup, so testers can't link a mailbox.
