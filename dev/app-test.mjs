// Clicks through the real app: terminals, tunnels, monitor and databases,
// against disposable SSH and PostgreSQL containers and a SQLite file.
//   node dev/app-test.mjs            all checks
//   node dev/app-test.mjs --keep     leave the app open afterwards (Ctrl+C ends)
// Needs docker, python3 and a graphical session; see app-driver.mjs.
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { build, launch, runChecks, until } from "./app-driver.mjs";
import { docker, fixtures, PG, removeFixtures } from "./app-fixtures.mjs";

let app;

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
check("theme and interface size (PL.3): applied at once and saved", async () => {
  const look = () => app.js(`return { theme: document.documentElement.dataset.theme, page: getComputedStyle(document.body).backgroundColor, width: innerWidth }`);
  const saved = () => JSON.parse(readFileSync(path.join(app.cfg, "settings.json"), "utf8"));
  await palette("Settings");
  await app.click("Dark");
  await until("the dark theme", async () => (await look()).theme === "dark");
  const dark = await look();
  await app.click("Light");
  await until("the light theme", async () => (await look()).theme === "light");
  const light = await look();
  if (dark.page === light.page) throw new Error(`the page stayed ${light.page}`);
  equal(saved().appearance, "light");
  await app.js("const s = hook.store.getState(); await s.saveSettings({ ...s.settings, interfaceScale: 125 }, true)");
  await until("a larger interface", async () => Math.abs((await look()).width * 1.25 - light.width) < 3);
  equal(saved().interfaceScale, 125);
  await palette("Use the dark theme");
  await until("the dark theme again", async () => (await look()).theme === "dark");
  await app.js("const s = hook.store.getState(); await s.saveSettings({ ...s.settings, interfaceScale: 100 }, true); s.closeTab(s.activeTab)");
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
  removeFixtures();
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
