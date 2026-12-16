<p align="center"><img src="docs/banner.svg" alt="owl-homelab-stack" width="100%"></p>

# owl-homelab-stack

[![CI](https://github.com/fsinama/owl-homelab-stack/actions/workflows/ci.yml/badge.svg)](https://github.com/fsinama/owl-homelab-stack/actions/workflows/ci.yml)

Docker Compose template for a private homelab: a Tailscale node, a Caddy reverse proxy that is reachable only over the tailnet, optional monitoring and optional nightly volume backups.

## Problem

Most homelab compose files start by publishing ports on the LAN and end with a forwarded port on the router. This template takes the opposite default: no port is published on the host at all. The reverse proxy lives in the Tailscale network namespace, gets its certificate from Tailscale, and every service behind it is hardened the same way and backed up.

## Quick start

Requirements: Docker Engine with Compose v2.20 or later, a Tailscale account with MagicDNS and HTTPS certificates enabled.

```bash
git clone https://github.com/fsinama/owl-homelab-stack.git
cd owl-homelab-stack
cp .env.example .env            # set TS_AUTHKEY, TS_HOSTNAME, TS_TAILNET
docker compose up -d            # Tailscale and Caddy
```

Open `https://<TS_HOSTNAME>.<TS_TAILNET>` from a device on the tailnet. Then enable what you need:

```bash
cp caddy/sites/uptime-kuma.caddy.example caddy/sites/uptime-kuma.caddy
cp caddy/sites/dozzle.caddy.example caddy/sites/dozzle.caddy
docker compose --profile monitoring --profile backup up -d
```

## Example

With the monitoring profile and both site files in place:

| URL | Service |
| --- | --- |
| `https://homelab.example.ts.net` | Plain text status line from Caddy |
| `https://homelab.example.ts.net:8443` | Uptime Kuma |
| `https://homelab.example.ts.net:8444` | Dozzle (container logs) |

Adding your own service takes one compose service on the `proxy` network and one site file:

```caddy
# caddy/sites/notes.caddy
{$TS_FQDN}:8445 {
	reverse_proxy notes:3000
}
```

Restoring a volume from an archive, with the services that use it stopped:

```bash
docker compose --profile monitoring stop uptime-kuma
scripts/restore.sh backups/homelab-2026-03-14T03-15-00.tar.gz uptime-kuma-data
docker compose --profile monitoring start uptime-kuma
```

## Architecture and configuration

```text
compose.yaml            every service; profiles select the optional ones
caddy/Caddyfile         global options and the import of sites/*.caddy
caddy/sites/            one file per proxied service (examples included)
scripts/restore.sh      restore one volume from an archive
.env.example            every variable the stack reads
test/stack.test.mjs     checks listed below
```

| Service | Profile | Image | Role |
| --- | --- | --- | --- |
| `tailscale` | core | `tailscale/tailscale` | Joins the tailnet; owns the network namespace of the proxy |
| `caddy` | core | `caddy` | Reverse proxy, TLS certificates from the Tailscale daemon |
| `uptime-kuma` | `monitoring` | `louislam/uptime-kuma` | Uptime checks and notifications |
| `socket-proxy` | `monitoring` | `tecnativa/docker-socket-proxy` | Read-only Docker API on an internal network |
| `dozzle` | `monitoring` | `amir20/dozzle` | Live container logs, through the socket proxy |
| `backup` | `backup` | `offen/docker-volume-backup` | Nightly archive of the data volumes, local and optionally S3 |

Applied to every service: `restart: unless-stopped`, `no-new-privileges`, a memory limit, a healthcheck, log rotation, an image pinned to an exact version, and `depends_on` with `service_healthy`. Only `tailscale` adds a capability (`NET_ADMIN`, needed for the `tailscale0` interface). The Docker socket is mounted read-only in `socket-proxy` only, with write requests disabled.

### Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `TS_AUTHKEY` | yes | Tailscale auth key; only needed until the node is registered |
| `TS_HOSTNAME` | yes | Machine name on the tailnet |
| `TS_TAILNET` | yes | Tailnet DNS name, for example `example.ts.net` |
| `TS_EXTRA_ARGS` | no | Extra arguments for `tailscale up` |
| `BACKUP_DIR` | no | Host directory for archives, default `./backups` |
| `BACKUP_CRON` | no | Schedule in UTC, default `15 3 * * *` |
| `BACKUP_RETENTION_DAYS` | no | Default `14` |
| `BACKUP_GPG_PASSPHRASE` | no | Encrypts archives when set |
| `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | no | S3-compatible copy |

### Backups

The `backup` service archives `tailscale-state`, `caddy-data` and `uptime-kuma-data`. Containers keep running during the archive, so a database that is being written can be captured mid-write; schedule the backup at a quiet hour, and test a restore before relying on it. A volume you add must also be mounted under `/backup/<name>` in the `backup` service: the tests fail when a data volume is not backed up.

### What the tests check

`npm test` validates the template statically and with `docker compose config`; it does not start containers or join a tailnet. It checks the hardening listed above for every service, that no port is published, that the Docker socket stays confined, that every named volume is declared and backed up, that `.env.example` matches the variables read by `compose.yaml` exactly and holds no secret, that each site example points at an existing service, and that the restore script refuses bad input.

```bash
npm install
npm test
```

## License

MIT, see [LICENSE](LICENSE).
