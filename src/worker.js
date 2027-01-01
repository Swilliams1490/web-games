import { DurableObject } from "cloudflare:workers";
import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from "obscenity";

// Top runs for LaneShooter. Everything except /api/* is served straight from ./public.
// Stored per run: a random id, the highest level, the biggest squad, when, and a name if the player typed one.
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const RUN = /^[0-9a-f]{24}$/;
const rude = new RegExpMatcher({ ...englishDataset.build(), ...englishRecommendedTransformers });
// letters, digits and a little punctuation, 12 at most. A rude name is dropped and the score still counts.
const cleanName = (v) => {
  const n = [...v.normalize("NFKC").replace(/[^\p{L}\p{N} ._'-]/gu, "").replace(/\s+/g, " ").trim()].slice(0, 12).join("").trim();
  return n && !rude.hasMatch(n) && !rude.hasMatch(n.replace(/[ ._'-]/g, "")) ? n : "";
};
// The owner's test name: the run shows while it is being played and is removed when it ends.
const TEST = "swilltest";
const whole = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/scores") return json({ error: "not found" }, 404);
    const board = env.SCORES.get(env.SCORES.idFromName("laneshooter"));

    if (request.method === "GET") {
      const run = url.searchParams.get("run") || "";
      return json(await board.top(RUN.test(run) ? run : ""));
    }
    if (request.method === "POST") {
      if (request.headers.get("origin") !== url.origin) return json({ error: "wrong origin" }, 403);
      const text = await request.text();
      if (text.length > 300) return json({ error: "too big" }, 413);
      let b;
      try { b = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
      if (!b || typeof b.run !== "string" || !RUN.test(b.run) || !whole(b.level, 500) || !whole(b.squad, 100000)) return json({ error: "bad score" }, 400);
      const result = await board.add(b.run, b.level, b.squad, typeof b.name === "string" ? cleanName(b.name.slice(0, 60)) : null, request.headers.get("cf-connecting-ip") || "", b.done === true, [0, 1, 2].includes(b.diff) ? b.diff : 1);
      return result ? json(result) : json({ error: "slow down" }, 429);
    }
    return json({ error: "method" }, 405);
  },
};

export class Scores extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, level INTEGER NOT NULL, squad INTEGER NOT NULL, at INTEGER NOT NULL)");
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "name")) this.sql.exec("ALTER TABLE runs ADD COLUMN name TEXT NOT NULL DEFAULT ''");
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "done")) this.sql.exec("ALTER TABLE runs ADD COLUMN done INTEGER NOT NULL DEFAULT 0");
    // 0 easy, 1 normal, 2 hard. Runs from before there was a choice are normal.
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "diff")) this.sql.exec("ALTER TABLE runs ADD COLUMN diff INTEGER NOT NULL DEFAULT 1");
    this.hits = new Map(); // in memory only: posts per address in the current minute
  }

  top(run) {
    const boards = [0, 1, 2].map((diff) => {
      const rows = this.sql.exec("SELECT run, level, squad, name FROM runs WHERE diff = ? ORDER BY level DESC, squad DESC, at ASC LIMIT 10", diff).toArray();
      return { top: rows.map(({ level, squad, name }) => ({ level, squad, name })), me: run ? rows.findIndex((r) => r.run === run) : -1 };
    });
    return { ...boards[1], boards }; // top and me on their own are the normal list, for pages opened before the three lists
  }

  add(run, level, squad, name, ip, done, diff) {
    const now = Date.now(), minute = Math.floor(now / 60000);
    if (this.minute !== minute) { this.minute = minute; this.hits.clear(); }
    const n = (this.hits.get(ip) || 0) + 1;
    this.hits.set(ip, n);
    if (n > 20) return null;

    // A run climbs a level at a time, so a big jump is not real play. The first report can be higher: older saves join mid-run.
    const old = this.sql.exec("SELECT level, squad, done FROM runs WHERE run = ?", run).toArray()[0];
    if (old?.done) return this.top(run); // the run is over: its score and name are locked
    if (level > (old ? old.level + 3 : 60)) return this.top(run);
    this.sql.exec(
      "INSERT INTO runs (run, level, squad, at, diff) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(run) DO UPDATE SET level = max(level, ?2), squad = max(squad, ?3), at = CASE WHEN ?2 > level OR ?3 > squad THEN ?4 ELSE at END",
      run, level, squad, now, diff,
    );
    if (name !== null) this.sql.exec("UPDATE runs SET name = ? WHERE run = ?", name, run);
    if (done) this.sql.exec("UPDATE runs SET done = 1 WHERE run = ?", run);
    // finished test runs go now, ones left open go after a day
    this.sql.exec("DELETE FROM runs WHERE lower(name) = ?1 AND (done = 1 OR at < ?2)", TEST, now - 86400000);
    // keep the table small
    this.sql.exec("DELETE FROM runs WHERE at < ?1 AND run NOT IN (SELECT run FROM (SELECT run, row_number() OVER (PARTITION BY diff ORDER BY level DESC, squad DESC, at ASC) AS n FROM runs) WHERE n <= 100)", now - 3 * 86400000);
    return this.top(run);
  }
}
