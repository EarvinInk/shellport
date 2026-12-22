---
title: Databases
description: Browse, query and edit PostgreSQL, MySQL, MariaDB and SQLite, directly or through an SSH host.
section: Features
order: 15
---

Shellport has a built-in database client. It works with **PostgreSQL**, **MySQL**, **MariaDB** and **SQLite**.

## Add a connection

1. Click the **cylinder** icon on the left rail, then **+**.
2. Pick the **engine**, then enter the **host**, **port**, **database** and **username**.
3. Pick a **stored password** from the vault, or type a new one. It is saved to the vault, never to the profile file. Or tick **Get the password from a password manager** to read it from the system keyring, `pass`, KeePassXC, Bitwarden or 1Password each time.
4. Optional: under **SSH tunnel**, choose one of your saved hosts. The host and port you entered are then resolved *from that server*, so a database listening on the server's `127.0.0.1:5432` is reachable without exposing it.
5. Click **Test connection**, then **Save**.

Have a connection string? Paste `postgres://user:password@host:5432/database?sslmode=require` (or a `mysql://`, `mariadb://` or `sqlite:` URL) into **Paste a connection string** and the fields fill themselves; the password goes to the vault when you save (`pgbouncer=true` turns on pooler mode).

The tunnel uses a random local port that only Shellport uses, and it closes with the tab. Jump hosts configured on the SSH host are used automatically.

### SQLite files

Pick **SQLite** and choose the file. To look into a file on a server, pick that server under **Connect through** and enter the path there. Shellport then fetches a copy over SFTP and opens it **read-only**; reconnect to fetch it again. Files up to 1 GB can be opened this way.

## Browse and query

Double-click a saved connection to open it in a tab.

- The **schema tree** on the left lists schemas, then tables, views and functions, then columns with their types and primary keys. Double-click a table or view to preview its first 100 rows, or right-click for **Show CREATE statement**.
- Write SQL in the editor and press **Ctrl+Enter**. If text is selected, only the selection runs. Scripts with several statements show one result tab per statement.
- **Suggestions** appear as you type: keywords, tables, and the columns of the tables in your query. After an alias and a dot (`o.`) you see only that table's columns. <kbd>Tab</kbd> or <kbd>Enter</kbd> accepts.
- <kbd>Alt</kbd>+<kbd>Z</kbd> wraps long lines.
- **Cancel** stops a long-running query on the server.
- **Row limit** caps how many rows each statement keeps; the status bar says when more rows existed.
- Click a cell and press **Ctrl+C** to copy it; double-click it to see the full value.
- Server notices (e.g. `NOTICE` from `RAISE`) appear in the status bar.

Your editor text is kept per connection between sessions.

## Copy and export

Click row numbers to select rows (<kbd>Shift</kbd> for a range, <kbd>Ctrl</kbd> for single rows). <kbd>Ctrl</kbd>+<kbd>C</kbd> copies them for pasting into a spreadsheet. **Copy or export** at the bottom right gives CSV, JSON or INSERT statements, to the clipboard or a file, for the selected rows or, with none selected, all loaded rows. Raise the row limit first if you need more.

## Edit rows

When a result comes from one table, **Edit rows** appears below it.

1. Double-click a cell or press <kbd>Enter</kbd> to change it. <kbd>Delete</kbd> sets it to NULL. **Add row** adds one, and the right-click menu deletes the selected rows. Changes are only marked in colour so far.
2. **Review and save** lists the exact SQL.
3. **Save** runs it. If any statement fails, or a row no longer exists, nothing is saved. A value someone else changed since you loaded the rows is overwritten without notice, so load the rows again first if others work on them.

Inside a transaction you opened yourself, the changes join it and wait for your **Commit**.

Editing needs a primary key, included in the query, and a plain `SELECT` from a single table. It isn't available for views, on read-only connections, behind a PostgreSQL connection pooler, or for MySQL tables whose engine has no transactions. Binary and computed columns can't be changed.

## Explain a query

**Explain** shows how the server would run the query, as a tree with estimated rows and costs. The step with the largest share is highlighted. The arrow next to it offers **Explain and measure**, which runs the query to show real times; only queries that read are measured. SQLite shows the steps without costs. **Show original** has the server's own output.

## Safety

Each connection has a **safety level**:

| Level | What happens |
|---|---|
| Off | Everything runs as typed. |
| Confirm risky (default) | Shellport asks before running `UPDATE` or `DELETE` without `WHERE`, `DROP`, `TRUNCATE` or `ALTER … DROP`, and lists each one with the reason. |
| Read-only | The server is asked to refuse writes for the session; a **Read-only** badge shows in the toolbar. For a hard guarantee, also connect with a database role that can only read. |

Give production connections a colour: it shows as a stripe on their tabs and toolbar.

## Transactions

After `BEGIN`, the toolbar shows **Transaction open** with **Commit** and **Rollback** (red, *Transaction failed*, after an error: roll back to continue). Closing the tab, reconnecting or deleting the connection while a transaction is open asks first, because it would roll the changes back. The connection's dot in the sidebar turns amber meanwhile.

## Large results and dropped connections

A single query only fetches the rows you asked for (the **Row limit**) from the server, and the grid draws just the rows on screen, so even million-row tables stay responsive.

If the server restarts or the network drops, Shellport reconnects once on its own and tells you; your last query is **not** run again (it might have been a write). Click **Run again** if you want it.

## Connection poolers

Behind PgBouncer or Supabase's pooler in transaction mode, tick **Behind a connection pooler** in the connection's Advanced section (Shellport also switches on its own when it notices one). Values then show as text, and read-only is checked by Shellport rather than the server.

## TLS

| Mode | Behaviour |
|---|---|
| Disable | No encryption. |
| Prefer | Encrypt if the server offers it; the certificate is not checked. |
| Require | Always encrypt; the certificate is not checked. |
| Verify full | Always encrypt, and check the certificate against public CAs and the host name. |

When tunnelling over SSH the traffic is already encrypted between you and the SSH server, so *Prefer* is usually enough.
