// Throwaway servers and a demo profile for app-test.mjs and ui-review.mjs:
// an SSH server, PostgreSQL behind it, and a SQLite file.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { until } from "./app-driver.mjs";

const dev = import.meta.dirname;
export const docker = (...a) => execFileSync("docker", ["--context", process.env.DOCKER_CONTEXT_NAME ?? "default", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const SSHD = "shellport-app-sshd";
export const PG = "shellport-app-postgres";
const tmp = mkdtempSync(path.join(tmpdir(), "spf."));
const started = [];

export async function fixtures() {
  const key = path.join(tmp, "key");
  copyFileSync(path.join(dev, "test_ed25519"), key);
  chmodSync(key, 0o600);
  const run = (name, ...args) => (docker("run", "-d", "--rm", "--name", name, ...args), started.push(name));
  // One network namespace, so the SSH host reaches PostgreSQL on its own 127.0.0.1.
  run(SSHD, "--hostname", "dev-box", "-p", "127.0.0.1:2297:2222", "-e", "USER_NAME=test", "-e", `PUBLIC_KEY=${readFileSync(path.join(dev, "test_ed25519.pub"), "utf8").trim()}`, "-e", "PUID=1000", "-e", "PGID=1000",
    "-e", "DOCKER_MODS=", "lscr.io/linuxserver/openssh-server:latest");
  run(PG, "--network", `container:${SSHD}`, "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_USER=shellport", process.env.POSTGRES_IMAGE ?? "postgres:16-alpine");
  await until("sshd", () => docker("exec", SSHD, "sh", "-c", "netstat -ltn | grep -c :2222 || true") !== "0", 40000);
  docker("exec", SSHD, "sed", "-i", "s/^AllowTcpForwarding no/AllowTcpForwarding yes/", "/config/sshd/sshd_config");
  docker("exec", SSHD, "sh", "-c", "pkill -HUP -o sshd || true");
  await until("postgres", () => docker("exec", PG, "pg_isready", "-h", "127.0.0.1", "-U", "shellport"), 60000);
  docker("exec", PG, "psql", "-q", "-h", "127.0.0.1", "-U", "shellport", "-c", "CREATE TABLE city (id int PRIMARY KEY, name text NOT NULL, people int); INSERT INTO city VALUES (1,'Oslo',700000),(2,'Bergen',290000),(3,'Tromso',78000)");
  const lite = path.join(tmp, "shop.db");
  execFileSync("python3", ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(\"CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL); INSERT INTO item(name,price) VALUES ('lamp',19.5),('desk',120)\"); c.commit()", lite]);
  const host = (id, name, more = {}) => ({ id, name, hostname: "127.0.0.1", port: 2297, username: "test", auth: { type: "key_file", path: key }, ...more });
  const db = (id, name, engine, more) => ({ id, name, engine, host: "", port: 0, ...more });
  return {
    "hosts.json": { hosts: [host("h1", "dev-box", { suggestCommands: true, forwards: [{ id: "f1", kind: "local", localPort: 25497, remoteHost: "127.0.0.1", remotePort: 5432 }] }), host("h2", "gate-box", { preConnect: "false" })] },
    "databases.json": { databases: [
      db("d1", "Cities", "postgres", { host: "127.0.0.1", port: 5432, database: "shellport", username: "shellport", viaHostId: "h1", sslMode: "disable" }),
      db("d2", "Shop", "sqlite", { database: lite }),
    ] },
  };
}

/** Stop the servers and delete the files. */
export function removeFixtures() {
  for (const name of started.splice(0).reverse())
    try {
      docker("rm", "-f", name);
    } catch {
      /* already gone */
    }
  rmSync(tmp, { recursive: true, force: true });
}
