// Clicks through the real app: terminals, tunnels, monitor and databases,
// against disposable SSH and PostgreSQL containers and a SQLite file.
//   node dev/app-test.mjs            all checks
//   node dev/app-test.mjs --keep     leave the app open afterwards (Ctrl+C ends)
// Needs docker, python3 and a graphical session; see app-driver.mjs.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, launch, runChecks, until } from "./app-driver.mjs";

const dev = import.meta.dirname;
const docker = (...a) => execFileSync("docker", ["--context", process.env.DOCKER_CONTEXT_NAME ?? "default", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const SSHD = "shellport-app-sshd";
const PG = "shellport-app-postgres";
const tmp = mkdtempSync(path.join(tmpdir(), "spf."));
const started = [];
let app;

async function fixtures() {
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

const checks = [];
const check = (name, fn) => checks.push([name, fn]);
const equal = (got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
};
/** Pick an action in the command palette. */
const palette = async (text) => {
  await app.key("Ctrl+Shift+P");
  await app.fill('input[placeholder^="Search hosts, databases"]', text);
  await app.click(text, { within: "[aria-label=\"Command palette\"]" });
};
/** Replace the visible SQL editor's text, as typing would. */
const sql = (text) =>
  until("the SQL editor", () =>
    app.js(`const el = [...document.querySelectorAll(".cm-content")].find((e) => hook.visible(e));
      if (!el) return false;
      el.focus();
      document.execCommand("selectAll");
      document.execCommand("insertText", false, args.text);
      return true`, { text }));
const runSql = async (text) => (await sql(text), await app.click("Run"));
/** Rows of the visible result grid. */
const grid = () => app.js(`const by = {};
  for (const td of document.querySelectorAll("td[data-cell]")) if (hook.visible(td)) (by[td.dataset.cell.split(":")[0]] ??= []).push(td.innerText.trim());
  return Object.values(by)`);
const waitGrid = (want) =>
  until("the result rows", async () => {
    const g = await grid();
    if (JSON.stringify(g) !== JSON.stringify(want)) throw new Error(`the grid shows ${JSON.stringify(g)}`);
    return true;
  });
const psql = (q) => docker("exec", PG, "psql", "-h", "127.0.0.1", "-U", "shellport", "-Atc", q);

check("local terminal: type, read the grid and cursor", async () => {
  await app.click("Local terminal");
  await app.waitScreen(/[$#] *$/m);
  await app.input("echo sum=$((40+2))\r");
  await app.waitScreen("sum=42");
  const s = await app.screen();
  if (!s.rows[s.cursor.y].slice(0, s.cursor.x).trim()) throw new Error("the cursor is not after the prompt");
});
check("SSH terminal: trust the host key and run a command", async () => {
  await palette("Terminal: dev-box");
  await app.click("Trust & connect");
  await app.waitScreen(/[$#] *$/m);
  await app.input("hostname; id -un\r");
  await app.waitScreen(/^dev-box\n(test)$/m);
});
check("full-screen programs use the alternate screen", async () => {
  await app.input("vi\r");
  await until("the alternate screen", async () => (await app.screen()).alternate);
  await app.input(":q!\r");
  await until("the normal screen", async () => !(await app.screen()).alternate);
});
check("command suggestions (M5.3): Tab fills in, never runs", async () => {
  await app.input("ech");
  await app.waitText("Tab fills in the first");
  // The terminal's own key handling, not just its input.
  await app.js(`document.querySelectorAll(".xterm-helper-textarea").forEach((e) => hook.visible(e) && e.focus());
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", keyCode: 9, bubbles: true, cancelable: true }))`);
  const s = await app.waitScreen(/[$#] echo/);
  if (/^\s*$/m.test(s.split(/[$#] echo ?/)[1].split("\n")[1] ?? "") === false) throw new Error("the command ran");
  await app.input("\x15");
});
check("system monitor (M5.1): figures and processes", async () => {
  await palette("System monitor");
  await app.waitText(/CPU\s+\d+%/);
  await app.waitText(/MEMORY\s+[\d.]+ [GM]B of/);
  await app.click("processes");
  await app.waitText("sshd");
  await app.click("Close monitor");
});
check("tunnels (M4.1): start, use and stop a saved forward", async () => {
  const reach = () => new Promise((ok) => {
    // PostgreSQL's SSLRequest is answered with one byte.
    const c = net.connect(25497, "127.0.0.1", () => c.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
    c.once("data", (d) => (c.destroy(), ok("NS".includes(String(d))))).once("error", () => ok(false)).once("close", () => ok(false));
  });
  await app.click("Tunnels");
  equal(await reach(), false);
  await app.click("Start");
  await until("an answer through the tunnel", reach);
  await app.waitText(/[1-9]\d* total/);
  await app.click("Stop");
  await until("the tunnel to close", async () => !(await reach()));
  await app.click("Done");
});
check("a failing command before connecting (M4.2) blocks; the host editor clears it", async () => {
  await palette("Terminal: gate-box");
  await app.waitText("pre-connect command for gate-box stopped the connection");
  await palette("Edit host: gate-box");
  await app.waitText("Algorithms");
  await app.fill('input[value="false"]', "");
  await app.click("Save");
  await until("the saved host", () => !JSON.parse(readFileSync(path.join(app.cfg, "hosts.json"), "utf8")).hosts.find((h) => h.id === "h2").preConnect);
  await palette("Terminal: gate-box");
  await app.waitScreen(/^dev-box:.*[$#] *$/m);
});
check("PostgreSQL through SSH (M6): query and explain", async () => {
  await palette("Database: Cities");
  await app.waitText("PostgreSQL 16");
  await runSql("SELECT id, name, people FROM city ORDER BY id");
  await waitGrid([["1", "Oslo", "700000"], ["2", "Bergen", "290000"], ["3", "Tromso", "78000"]]);
  await app.click("Explain");
  await app.waitText("Query plan");
  await app.waitText(/(Seq|Index) Scan/);
  await app.click("Close the plan");
  await app.click("More ways to explain");
  await app.click("Explain and measure (runs it)");
  await app.waitText(/Query plan[\s\S]*\d ms/);
  await app.click("Close the plan");
  // Opens only: choosing a format would replace your clipboard.
  await app.click("Copy or export");
  await app.waitText(/CSV[\s\S]*JSON[\s\S]*INSERT/);
  await app.key("Escape");
});
check("SQL autocomplete (M6.1) offers the table's columns", async () => {
  await sql("SELECT * FROM city c WHERE c.");
  await app.js("document.execCommand('insertText', false, 'peo')");
  await until("the completion list", () => app.js("return [...document.querySelectorAll('.cm-tooltip-autocomplete li')].some((l) => l.innerText.includes('people'))"));
  await app.js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }))");
});
check("fast typing in the editor loses nothing", async () => {
  await sql("");
  // One key at a time, each in its own event, with the app busy redrawing.
  const got = await app.js(`const want = "SELECT id, name FROM city WHERE people > 1000 AND name <> 'x' ".repeat(6);
    for (const c of want) { document.execCommand("insertText", false, c); await new Promise((r) => setTimeout(r, Math.random() * 3)); }
    await new Promise((r) => setTimeout(r, 300));
    const el = [...document.querySelectorAll(".cm-content")].find((e) => hook.visible(e));
    return [el.innerText.replace(/\\s+$/, "").length, want.trimEnd().length]`);
  equal(got[0], got[1]);
});
check("edit a row (M6.5): reviewed, saved, really in the database", async () => {
  await runSql("SELECT id, name, people FROM city ORDER BY id DESC");
  await waitGrid([["3", "Tromso", "78000"], ["2", "Bergen", "290000"], ["1", "Oslo", "700000"]]);
  await app.click("Edit rows");
  await app.waitText("Review and save");
  await app.click("Bergen", { within: "td[data-cell], tr[data-row]", type: "dblclick" });
  await app.fill("td[data-cell] input", "Bodo");
  await app.key("Enter");
  equal(psql("SELECT name FROM city WHERE id = 2"), "Bergen");
  await app.click(/^Review/);
  await app.waitText(/UPDATE .*city.*Bodo/);
  await app.click("Save");
  await until("the change in the database", () => psql("SELECT name FROM city WHERE id = 2") === "Bodo");
});
check("SQLite file (M6.6): query and CREATE statement (M6.3)", async () => {
  await palette("Database: Shop");
  await app.waitText("SQLite 3");
  await runSql("SELECT name, price FROM item ORDER BY id");
  await waitGrid([["lamp", "19.5"], ["desk", "120"]]);
  await app.click("Tables");
  await app.click("item", { within: "[data-tree-node]", type: "contextmenu" });
  await app.click("Show CREATE statement");
  await app.waitText("CREATE TABLE item");
});

let failed = 0;
async function cleanup() {
  await app?.stop();
  for (const c of started.reverse()) try { docker("rm", "-f", c); } catch { /* already gone */ }
  rmSync(tmp, { recursive: true, force: true });
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => cleanup().finally(() => process.exit(130)));
try {
  // The build and the servers don't need each other.
  const [files] = await Promise.all([fixtures(), build()]);
  app = await launch({ files, built: true, env: { PS1: "$ " } });
  failed = await runChecks(checks);
  if (process.argv.includes("--keep")) await new Promise(() => {});
} finally {
  await cleanup();
}
process.exit(failed ? 1 : 0);
