// Runs migrations/meterlock.sql and supabaseStore() against a real Postgres, with 40 separate connections at once.
// Not part of `npm test`, because it needs a Postgres install and the `postgres` package:
//
//   PG_BIN=/path/to/postgres/bin PG_MODULE=/path/to/node_modules/postgres WORK_DIR=/a/new/empty/folder node scripts/real-postgres.mjs
//
// It makes its own database inside WORK_DIR and never touches another one. It leaves that folder for you to remove.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGuard } from "../src/middleware/index.mjs";
import { supabaseStore } from "../src/middleware/stores/supabase.mjs";

const { PG_BIN, PG_MODULE, WORK_DIR } = process.env;
if (!PG_BIN || !PG_MODULE || !WORK_DIR) {
  console.error("Set PG_BIN (the folder with initdb and postgres), PG_MODULE (the folder of the postgres package) and WORK_DIR (a new, empty folder).");
  process.exit(2);
}
if (fs.readdirSync(WORK_DIR).length) {
  console.error("WORK_DIR must be empty.");
  process.exit(2);
}
const postgres = createRequire(import.meta.url)(PG_MODULE);
const here = path.dirname(fileURLToPath(import.meta.url));
const exe = (n) => path.join(PG_BIN, process.platform === "win32" ? `${n}.exe` : n);
const data = path.join(WORK_DIR, "data");
const port = await new Promise((ok) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => ok(p));
  });
});
execFileSync(exe("initdb"), ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C"], { stdio: ["ignore", "ignore", "inherit"] });
const server = spawn(exe("postgres"), ["-D", data, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "max_connections=60", "-c", "shared_buffers=16MB"], { stdio: "ignore" });
const conn = { host: "127.0.0.1", port, user: "postgres", database: "postgres", onnotice() {} };
// One connection, or a pool: query(text, values) gives rows.
const client = (max) => {
  const db = postgres({ ...conn, max });
  const query = (c) => (text, values) => c.unsafe(text, values);
  return { query: query(db), end: () => db.end(), async hold() { const c = await db.reserve(); return { query: query(c), release: () => c.release() }; } };
};
let pool, admin;
let passed = 0;
const step = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

try {
  admin = await connect();
  // The three roles every Supabase project has. Supabase also gives them rights on new tables and functions by
  // default, so the migration has to take those back.
  await admin.query("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; grant usage on schema public to anon, authenticated, service_role;");
  await admin.query("alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;");
  const sql = fs.readFileSync(path.join(here, "..", "migrations", "meterlock.sql"), "utf8");
  await step("the migration runs", () => admin.query(sql));
  await step("the migration can run twice", () => admin.query(sql));

  pool = client(40);
  // Stands in for Supabase's REST layer: named arguments, run as service_role, real SQL underneath.
  const fetchFn = async (url, init) => {
    const name = url.split("/rpc/")[1];
    assert.match(name, /^meterlock_[a-z]+$/);
    const args = JSON.parse(init.body), keys = Object.keys(args);
    const c = await pool.hold();
    try {
      await c.query("set role service_role");
      const r = await c.query(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as out`, Object.values(args));
      return Response.json(r[0].out);
    } catch (e) {
      return Response.json({ message: e.message }, { status: 400 });
    } finally {
      await c.query("reset role").catch(() => {});
      c.release();
    }
  };
  const store = supabaseStore({ url: "http://127.0.0.1", serviceKey: "fake-key-for-the-test", fetchFn });
  const usedBy = async (key) => Number((await admin.query("select used from public.meterlock_counters where key = $1", [key]))[0].used);
  await Promise.all(Array.from({ length: 40 }, () => pool.query("select pg_sleep(0.05)"))); // open all 40 connections first

  await step("40 calls at once on a new counter, 25 rounds: exactly 5 get through every time", async () => {
    for (let round = 0; round < 25; round++) {
      const r = await Promise.all(Array.from({ length: 40 }, () => store.reserve(`race:${round}`, 10, 50, 60)));
      assert.equal(r.filter((x) => x.ok).length, 5);
      assert.equal(await usedBy(`race:${round}`), 50);
    }
  });
  await step("control: a plain check-then-add on the same database does overspend, so this test can see a race", async () => {
    await admin.query("create table public.racy (key text primary key, used bigint not null)");
    let worst = 0;
    for (let round = 0; round < 10; round++) {
      await admin.query("insert into public.racy values ($1, 0)", [`r${round}`]);
      const r = await Promise.all(Array.from({ length: 40 }, async () => {
        const u = Number((await pool.query("select used from public.racy where key = $1", [`r${round}`]))[0].used);
        if (u + 10 > 50) return false;
        await pool.query("update public.racy set used = used + 10 where key = $1", [`r${round}`]);
        return true;
      }));
      worst = Math.max(worst, r.filter(Boolean).length);
    }
    assert.ok(worst > 5, `expected more than 5, saw ${worst}`);
  });
  await step("a refused call says what is used and adds nothing", async () => {
    assert.deepEqual(await store.reserve("race:0", 1, 50, 60), { ok: false, used: 50 });
    assert.deepEqual(await store.reserve("never-seen", 60, 50, 60), { ok: false, used: 0 });
  });
  await step("adjust adds, takes away, and never goes below zero", async () => {
    await store.adjust("adj", 30, 60);
    await store.adjust("adj", -10, 60);
    assert.deepEqual(await store.reserve("adj", 1, 21, 60), { ok: true, used: 21 });
    await store.adjust("adj", -500, 60);
    assert.equal(await usedBy("adj"), 0);
  });
  await step("the whole limiter: 40 callers at once against one total budget, then settling gives the rest back", async () => {
    const totalDaily = 550;
    const guard = createGuard({ store, platform: "other", models: ["m"], maxTokens: 100, perUser: false, perIp: false, storeTimeoutMs: 10_000, budget: { perUserDaily: 1000, totalDaily } });
    const gates = await Promise.all(Array.from({ length: 40 }, (_, i) => guard.begin({ headers: {} }, { userId: `u${i}`, body: { messages: [{ content: "x" }] } })));
    const open = gates.filter((g) => g.ok);
    assert.equal(open.length, Math.floor(totalDaily / open[0].reserved));
    for (const g of gates) if (!g.ok) assert.equal(g.error, "budget_exhausted", String(g.cause));
    for (const g of open) assert.equal((await g.settle({ inputTokens: 1, outputTokens: 1 })).ok, true);
    const total = await admin.query("select used from public.meterlock_counters where key like 'budget:total:%'");
    assert.equal(Number(total[0].used), open.length * 2);
  });
  await step("anon and signed-in users can't read the table or run any of the functions", async () => {
    const tries = ["select * from public.meterlock_counters", "insert into public.meterlock_counters values ('x', 0, now())", "select public.meterlock_reserve('x', 1, 9, 60)", "select public.meterlock_adjust('race:0', -50, 60)", "select public.meterlock_cleanup()"];
    for (const role of ["anon", "authenticated"]) {
      for (const q of tries) {
        const c = await pool.hold();
        try {
          await c.query(`set role ${role}`);
          await assert.rejects(c.query(q), /permission denied/, `${role}: ${q}`);
        } finally {
          await c.query("reset role");
          c.release();
        }
      }
    }
  });
  await step("bad arguments are refused", async () => {
    await assert.rejects(store.reserve("neg", -5, 50, 60));
    await assert.rejects(store.reserve("ttl", 5, 50, 0));
  });
  console.log(`\n${passed} checks passed on Postgres ${(await admin.query("show server_version"))[0].server_version}`);
} finally {
  await pool?.end().catch(() => {});
  await admin?.end().catch(() => {});
  await new Promise((ok) => {
    if (server.exitCode !== null) return ok();
    server.once("exit", ok);
    server.kill("SIGINT");
  });
}

async function connect() {
  for (let i = 0; ; i++) {
    const c = client(1);
    try {
      await c.query("select 1");
      return c;
    } catch (e) {
      await c.end().catch(() => {});
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
