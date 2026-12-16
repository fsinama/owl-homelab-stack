import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const composeText = readFileSync(join(root, "compose.yaml"), "utf8");
const compose = parse(composeText, { merge: true });
const services = Object.entries(compose.services);
const envExample = readFileSync(join(root, ".env.example"), "utf8");
const hasDocker = spawnSync("docker", ["compose", "version"]).status === 0;

describe("compose.yaml", () => {
  it("hardens every service", () => {
    for (const [name, service] of services) {
      assert.equal(service.restart, "unless-stopped", `${name}: restart`);
      assert.deepEqual(service.security_opt, ["no-new-privileges:true"], `${name}: security_opt`);
      assert.ok(service.mem_limit, `${name}: mem_limit`);
      assert.ok(service.healthcheck?.test, `${name}: healthcheck`);
      assert.equal(service.logging?.options?.["max-size"], "10m", `${name}: log rotation`);
      assert.notEqual(service.privileged, true, `${name}: privileged`);
    }
  });

  it("pins every image to an exact version", () => {
    for (const [name, service] of services)
      assert.match(service.image, /:v?\d+\.\d+\.\d+(-[a-z0-9]+)?$/, `${name}: ${service.image}`);
  });

  it("publishes no port on the host", () => {
    for (const [name, service] of services) {
      assert.equal(service.ports, undefined, `${name} publishes ports`);
      assert.notEqual(service.network_mode, "host", `${name} uses the host network`);
    }
  });

  it("mounts the Docker socket read-only, in one service, on an internal network", () => {
    const withSocket = services.filter(([, s]) => (s.volumes ?? []).some((v) => String(v).includes("docker.sock")));
    assert.deepEqual(withSocket.map(([name]) => name), ["socket-proxy"]);
    const [, proxy] = withSocket[0];
    assert.deepEqual(proxy.volumes, ["/var/run/docker.sock:/var/run/docker.sock:ro"]);
    assert.deepEqual(proxy.networks, ["docker-api"]);
    assert.equal(compose.networks["docker-api"].internal, true);
    assert.equal(proxy.environment.POST, 0);
  });

  it("grants capabilities only to Tailscale", () => {
    for (const [name, service] of services)
      assert.deepEqual(service.cap_add, name === "tailscale" ? ["NET_ADMIN"] : undefined, name);
  });

  it("declares every named volume it mounts and backs up every data volume", () => {
    const declared = Object.keys(compose.volumes);
    const named = (service) =>
      (service.volumes ?? []).map((v) => String(v).split(":")[0]).filter((source) => /^[a-z][a-z0-9-]*$/.test(source));
    for (const [name, service] of services)
      for (const volume of named(service)) assert.ok(declared.includes(volume), `${name}: volume ${volume} is not declared`);
    const backedUp = named(compose.services.backup);
    const data = declared.filter((v) => !["tailscale-socket", "caddy-config"].includes(v));
    assert.deepEqual([...backedUp].sort(), [...data].sort());
    for (const mount of compose.services.backup.volumes.slice(0, -1)) assert.match(mount, /:\/backup\/[a-z-]+:ro$/);
  });

  it("waits for healthy dependencies", () => {
    for (const [name, service] of services)
      for (const [dependency, options] of Object.entries(service.depends_on ?? {}))
        assert.equal(options.condition, "service_healthy", `${name} -> ${dependency}`);
  });
});

describe(".env.example", () => {
  const documented = [...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  const used = [...new Set([...composeText.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))];

  it("documents every variable the stack reads, and nothing else", () => {
    assert.deepEqual([...documented].sort(), [...used].sort());
  });

  it("contains no secret", () => {
    for (const key of ["TS_AUTHKEY", "BACKUP_GPG_PASSPHRASE", "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_S3_ACCESS_KEY_ID"])
      assert.match(envExample, new RegExp(`^${key}=$`, "m"), key);
  });

  it("gives a default to every optional variable used by compose", () => {
    const required = ["TS_AUTHKEY", "TS_HOSTNAME", "TS_TAILNET"];
    for (const name of used.filter((v) => !required.includes(v)))
      assert.match(composeText, new RegExp(`\\$\\{${name}:-`), `${name} has no default`);
  });
});

describe("caddy", () => {
  it("ships site examples for each proxied service on distinct ports", () => {
    const examples = readdirSync(join(root, "caddy", "sites")).filter((f) => f.endsWith(".caddy.example"));
    assert.deepEqual(examples, ["dozzle.caddy.example", "uptime-kuma.caddy.example"]);
    const ports = examples.map((file) => /^\{\$TS_FQDN\}:(\d+) \{$/m.exec(readFileSync(join(root, "caddy", "sites", file), "utf8"))?.[1]);
    assert.equal(new Set(ports).size, 2);
    for (const file of examples) {
      const upstream = /reverse_proxy ([a-z-]+):\d+/.exec(readFileSync(join(root, "caddy", "sites", file), "utf8"))?.[1];
      assert.ok(compose.services[upstream], `${file}: unknown upstream ${upstream}`);
    }
  });
});

describe("docker compose", { skip: hasDocker ? false : "docker compose is not installed" }, () => {
  it("accepts the file with every profile and the example environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "owl-homelab-"));
    cpSync(join(root, "compose.yaml"), join(dir, "compose.yaml"));
    mkdirSync(join(dir, "caddy", "sites"), { recursive: true });
    writeFileSync(join(dir, ".env"), envExample.replace(/^TS_AUTHKEY=$/m, "TS_AUTHKEY=tskey-auth-test"));
    const out = execFileSync("docker", ["compose", "--profile", "*", "config", "--format", "json"], { cwd: dir, encoding: "utf8" });
    const resolved = JSON.parse(out);
    assert.deepEqual(Object.keys(resolved.services).sort(), services.map(([name]) => name).sort());
    assert.equal(resolved.services.caddy.environment.TS_FQDN, "homelab.example.ts.net");
    assert.equal(resolved.services.backup.environment.BACKUP_RETENTION_DAYS, "14");
  });

  it("starts only the core services without a profile", () => {
    const out = execFileSync("docker", ["compose", "config", "--services"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TS_AUTHKEY: "x", TS_HOSTNAME: "h", TS_TAILNET: "t.ts.net" },
    });
    assert.deepEqual(out.trim().split("\n").sort(), ["caddy", "tailscale"]);
  });
});

describe("restore script", () => {
  it("rejects bad usage before touching Docker", () => {
    const script = join(root, "scripts", "restore.sh");
    assert.equal(spawnSync("sh", [script]).status, 2);
    assert.equal(spawnSync("sh", [script, "/nonexistent.tar.gz", "caddy-data"]).status, 2);
    const dir = mkdtempSync(join(tmpdir(), "owl-homelab-restore-"));
    mkdirSync(join(dir, "backup", "caddy-data"), { recursive: true });
    writeFileSync(join(dir, "backup", "caddy-data", "file"), "x");
    execFileSync("tar", ["-czf", "a.tar.gz", "backup"], { cwd: dir });
    const wrong = spawnSync("sh", [script, join(dir, "a.tar.gz"), "uptime-kuma-data"], { encoding: "utf8" });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /archive has no backup\/uptime-kuma-data\/ directory/);
  });
});
