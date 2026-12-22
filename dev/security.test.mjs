// Unit tests for terminal hardening and redaction. Run: node --test dev/*.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanPaste, cleanTitle, clipboardWrite, hasHiddenText, linkQuestion, MAX_STRING, OutputGuard, preview } from "../src/lib/termGuard.ts";
import { finder, redactor } from "../src/lib/redact.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
/** Whole, and cut into chunks of every small size: the result must not depend on it. */
function guard(input) {
  const bytes = typeof input === "string" ? enc(input) : input;
  const whole = dec(new OutputGuard().push(bytes));
  for (const size of bytes.length > 5000 ? [4093] : [1, 2, 3, 7]) {
    const g = new OutputGuard();
    const parts = [];
    for (let i = 0; i < bytes.length; i += size) parts.push(...g.push(bytes.slice(i, i + size)));
    assert.equal(dec(Uint8Array.from(parts)), whole, `chunks of ${size}`);
  }
  return whole;
}

test("ordinary output is unchanged", () => {
  for (const s of [
    "plain text\r\n",
    "£5 ½ é 日本語 🎉 Â\u00a0",
    "\x1b[1;38;5;208mcolour\x1b[0m \x1b[48;2;255;128;0m \x1b[?1049h\x1b[?2004h\x1b[9999;9999H\x1b[6n",
    "\x1b]0;title\x07\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\",
    "\x1bPtmux;x\x1b\\\x1b(B\x1b7\x1b8\x1b=\x1bM",
    "\u009b31mC1\u009b0m\u009d0;t\u009c",
  ])
    assert.equal(guard(s), s);
});
test("huge repeat counts are capped", () => {
  assert.equal(guard("\x1b[2147483647S"), "\x1b[2147S");
  assert.equal(guard("\x1b[1;2147483647T"), "\x1b[1;2147T");
  assert.equal(guard("x\u009b999999999b"), "x\u009b9999b");
  assert.equal(guard("\x1b[00000000000000005L"), "\x1b[00000000000000005L");
  assert.equal(guard("\x1b[123\x0a45678M"), "\x1b[123\x0a4M");
});
test("endless strings are cancelled, and what follows still shows", () => {
  for (const [open, close] of [["\x1b]0;", "\x07"], ["\x1b]52;c;", "\x1b\\"], ["\x1bPq", "\x1b\\"], ["\x1b_", "\x1b\\"], ["\u009d0;", "\u009c"], ["\x1bX", "\x18"]]) {
    const out = guard(open + "A".repeat(MAX_STRING * 3) + close + "after");
    assert.ok(out.length < MAX_STRING + 40, `${JSON.stringify(open)}: ${out.length}`);
    assert.ok(out.includes("\x18") && out.endsWith("after"), JSON.stringify(out.slice(-20)));
  }
  // BEL doesn't end a DCS string.
  assert.ok(!guard("\x1bPq" + "A".repeat(MAX_STRING + 5) + "\x07B").endsWith("B"));
});
test("random bytes: never longer, never stuck", () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8;
  const pool = [0x1b, 0x5b, 0x5d, 0x50, 0xc2, 0x9b, 0x9d, 0x9c, 0x07, 0x18, 0x39, 0x3b, 0x41, 0x6d, 0x5c];
  for (let k = 0; k < 300; k++) {
    const b = Uint8Array.from({ length: 200 }, () => pool[rnd() % pool.length]);
    assert.ok(new OutputGuard().push(b).length <= b.length);
    guard(b);
  }
});

test("pasted text can't end bracketed paste", () => {
  assert.equal(cleanPaste("ls\x1b[201~\nrm -rf x\n"), "ls[201~\nrm -rf x\n");
  assert.equal(cleanPaste("a\u009b201~b\x03\x15\tc\r\n"), "a201~b\tc\r\n");
  assert.ok(hasHiddenText("safe\u202etxt") && hasHiddenText("a\u200bb") && !hasHiddenText("👨‍👩‍👧 é العربية"));
  assert.equal(preview("a\u202eb\n2\n3\n", 2), "a�b\n2\n… 1 more");
});
test("titles", () => {
  assert.equal(cleanTitle("  a\u202eb\n\x07c  "), "a b c");
  assert.equal([...cleanTitle("🎉".repeat(300))].length, 80);
});
test("clipboard writes", () => {
  assert.equal(clipboardWrite("c;aGVsbG8="), "hello");
  assert.equal(clipboardWrite(";w6k="), "é");
  for (const s of ["c;?", "?", "c;", "c;!!", ""]) assert.equal(clipboardWrite(s), null);
  assert.equal(clipboardWrite("c;" + btoa("x\x1b[201~y")), "x[201~y");
});
test("link question names the real site", () => {
  assert.match(linkQuestion("https://github.com@evil.example/x").text, /goes to evil\.example\.\n.*before the @/);
  assert.match(linkQuestion("https://gіthub.com").text, /other alphabets/);
  assert.ok(linkQuestion("https://a.example/" + "x".repeat(9000)).text.length < 700);
  for (const s of ["file:///etc/passwd", "javascript:alert(1)", "nope"]) assert.equal(linkQuestion(s), null);
});

const known = { hosts: ["web1.example.com", "203.0.113.9", "db"], users: ["alice", "root"] };
const marked = (s) => finder(known)(s).map((f) => `${f.kind}:${s.slice(f.start, f.end)}`);
test("finds what identifies you", () => {
  assert.deepEqual(marked("alice@web1:~$ ssh root@198.51.100.7"), ["user:alice", "host:web1", "address:198.51.100.7"]);
  assert.deepEqual(marked("carol@other.example.net and bob@[2001:db8::5]"), ["user:carol", "host:other.example.net", "user:bob", "address:[2001:db8::5]"]);
  assert.deepEqual(marked("eth0 2001:db8::1/64 fe80::1 02:42:ac:11:00:02 10.0.0.1:22."), ["address:2001:db8::1", "address:fe80::1", "address:02:42:ac:11:00:02", "address:10.0.0.1"]);
  assert.deepEqual(marked("/home/alice/x WEB1.example.com"), ["user:alice", "host:WEB1.example.com"]);
});
test("leaves ordinary text alone", () => {
  for (const s of ["127.0.0.1:5432 ::1 0.0.0.0", "12:34:56 up 3 days", "std::string foo::bar", "react@19.0.2 @types/node", "alicent web10 my-web1", "v1.2.3 1.2.3.4.5", "root@localhost"]) assert.deepEqual(marked(s), [], s);
});
test("replacements are consistent and complete", () => {
  const r = redactor(known);
  assert.equal(r("alice@web1 → 10.0.0.1"), "<user-1>@<host-1> → <address-1>");
  assert.equal(r("10.0.0.2, 10.0.0.1, alice"), "<address-2>, <address-1>, <user-1>");
});
