# Hosting a tester demo on your own server

Everything runs on the machine that already runs Ollama. Testers get an
`https://` link through a Cloudflare Tunnel, so no router ports are opened and
Ollama and the database are never exposed to the internet.

```
tester ──https──▶ Cloudflare ──tunnel──▶ cloudflared ──▶ app:3000 ──▶ Ollama (host:11434)
                                                           └──▶ Postgres (internal only)
```

## 1. Check Ollama is reachable from Docker

- **Docker Desktop (Mac/Windows):** nothing to do, `host.docker.internal` reaches it.
- **Linux:** Ollama listens on `127.0.0.1` by default, which containers can't
  reach. Make it listen on the Docker bridge as well:
  `sudo systemctl edit ollama` → add
  ```
  [Service]
  Environment="OLLAMA_HOST=0.0.0.0"
  ```
  then `sudo systemctl restart ollama`. Make sure your firewall does **not**
  allow port 11434 from outside your machine/LAN.

Pull the models once: `ollama pull qwen2.5:7b` and `ollama pull qwen2.5vl:7b`.

## 2. Configure

```bash
cp .env.demo.example .env.demo
openssl rand -hex 32   # run 3 times: DB_PASSWORD, JWT_SECRET, ENCRYPTION_KEY
```
Fill those in plus `SEED_ADMIN_PASSWORD`.

## 3. Start the app (local only, no tunnel yet)

```bash
docker compose -f docker-compose.demo.yml --env-file .env.demo up -d --build
docker compose -f docker-compose.demo.yml --env-file .env.demo logs -f app
```
Open http://localhost:3000, sign in, upload a file from `samples/`, and check
it extracts. Nothing is public at this point.

## 4. Go public

**Quick tunnel (no account, link changes on restart):**
```bash
docker compose -f docker-compose.demo.yml --env-file .env.demo --profile quick up -d
docker compose -f docker-compose.demo.yml --env-file .env.demo logs tunnel-quick | grep trycloudflare
```

**Named tunnel (your domain on Cloudflare, stable link):** in the Cloudflare
dashboard → Zero Trust → Networks → Tunnels → Create tunnel (cloudflared),
add a public hostname pointing at `http://app:3000`, copy the token into
`TUNNEL_TOKEN`, set `APP_URL` to that hostname, then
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

- Testers should upload the files in `samples/` or made-up invoices only, never real financial data.
- Gmail connection is not configured in this setup, so testers can't link a mailbox.
