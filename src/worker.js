import { DurableObject } from "cloudflare:workers";
import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from "obscenity";

// Top runs for LaneShooter. Everything except /api/* is served straight from ./public.
// Stored per run: a random id, the highest level, the biggest squad, seconds played, when, and a name if the player typed one.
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
// Players: a name and a 6-digit code the game makes up. Only scrambled copies of codes, sign-in keys and addresses are kept.
const TOKEN = /^[0-9a-f]{48}$/;
const hash = async (v) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("laneshooter:" + v)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newToken = () => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newCode = () => {
  let n;
  do n = crypto.getRandomValues(new Uint32Array(1))[0]; while (n >= 4294000000); // no bias
  return String(n % 1000000).padStart(6, "0");
};
// What a player keeps for good: w = Boss Tokens ever found, v = a counter that goes up with every change, t = the Boss Tree. [most steps, cost each], same as TREE in the game. used = tokens spent to keep a run going, on relic rerolls and on perks traded in for prestige, star = prestige stars, ad = the one free heart is gone.
const TREE = { gold: [5, 1], head: [4, 1], lv: [5, 1], div: [1, 3], plus: [5, 1], luck: [2, 1], tok: [5, 1], hit: [10, 1], shield: [1, 3], heart: [1, 3], arm: [1, 3], hag: [5, 1], easy: [10, 1], ride: [1, 5], chain: [1, 6], last: [1, 7], keep: [1, 8], hunt: [1, 10], sgate: [1, 12], bank: [5, 3], used: [5000, 1], ad: [1, 0], star: [99, 0] };
const RENAME = 20000; // gold a new name costs, same as T.RENAME in the game
const cleanPerm = (p) => {
  if (!p || typeof p !== "object" || !Number.isInteger(p.w) || p.w < 0 || p.w > 5000 || !Number.isInteger(p.v) || p.v < 0 || p.v > 1e6 || !p.t || typeof p.t !== "object") return null;
  const t = {};
  let spent = 0;
  for (const k in TREE) { const n = p.t[k] || 0; if (!Number.isInteger(n) || n < 0 || n > TREE[k][0]) return null; if (n) t[k] = n; spent += n * TREE[k][1]; }
  const g = Number.isInteger(p.g) && p.g >= 0 && p.g <= 1e8 ? p.g : null; // gold bank. Pages from before it was there don't send one: theirs stays as it is
  const r = Number.isInteger(p.r) && p.r >= 0 && p.r <= 1e6 ? p.r - p.r % 4 : null; // boss relics, 4 to a relic. There are no pieces any more, so what is left over goes. Same rule as gold for older pages
  return spent <= p.w ? { w: p.w, v: p.v, t, g, r } : null;
};
// Achievements: a = earned, k and d = bosses beaten and bosses that won, by their place in the order. x and y = the same for relic fights. The badge is the one shown next to the name.
const ACH = new Set("slick all l26 l50 n10 h10 h50 c10 c20 cl20 m500 m1000 m2500 noloss thread bite draw rocket pistol butter oops nemesis ad hoard million".split(" "));
const cleanAch = (h) => {
  const o = { a: {}, k: {}, d: {}, x: {}, y: {} };
  if (!h || typeof h !== "object") return o;
  for (const id of ACH) if (h.a?.[id]) o.a[id] = 1;
  for (const c of ["k", "d", "x", "y"]) for (let i = 1; i <= 30; i++) { const n = h[c]?.[i]; if (Number.isInteger(n) && n > 0) o[c][i] = Math.min(n, 99999); }
  if (Number.isInteger(h.g) && h.g > 0) o.g = Math.min(h.g, 1e9); // all the gold ever banked, spent or not
  // looks bought with gold. o: what is owned, w: what is worn (u uniform, h hat, b bullets, f flag)
  const l = h.l, id = (x) => typeof x === "string" && /^[a-z]{2,8}$/.test(x);
  if (l && typeof l === "object") {
    o.l = { o: {}, w: {} };
    for (const k of Object.keys(l.o || {}).slice(0, 80)) if (id(k) && l.o[k]) o.l.o[k] = 1;
    for (const k of ["u", "h", "b", "f"]) if (id(l.w?.[k])) o.l.w[k] = l.w[k];
  }
  return o;
};
// The daily run's day changes at midnight Eastern
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const whole = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const scores = url.pathname === "/api/scores", player = url.pathname === "/api/player", active = url.pathname === "/api/active";
    if (!scores && !player && !active) return json({ error: "not found" }, 404);
    const board = env.SCORES.get(env.SCORES.idFromName("laneshooter"));

    if (scores && request.method === "GET") {
      const run = url.searchParams.get("run") || "";
      return json(await board.top(RUN.test(run) ? run : ""));
    }
    if (request.method !== "POST") return json({ error: "method" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "wrong origin" }, 403);
    const text = await request.text();
    if (text.length > 6000) return json({ error: "too big" }, 413);
    let b;
    try { b = JSON.parse(text); } catch { return json({ error: "bad json" }, 400); }
    if (!b || typeof b !== "object") return json({ error: "bad json" }, 400);
    const ip = request.headers.get("cf-connecting-ip") || "";
    if (active) return typeof b.id === "string" && RUN.test(b.id) ? json({ n: await board.active(b.id, ip, b.off === true) }) : json({ error: "bad id" }, 400);
    const key = typeof b.token === "string" && TOKEN.test(b.token) ? await hash("token:" + b.token) : "";

    if (scores) {
      if (typeof b.run !== "string" || !RUN.test(b.run) || !whole(b.level, 500) || !whole(b.squad, 100000)) return json({ error: "bad score" }, 400);
      const result = await board.add(b.run, b.level, b.squad, typeof b.name === "string" ? cleanName(b.name.slice(0, 60)) : null, ip, b.done === true, [0, 1, 2, 3].includes(b.diff) ? (b.v === 2 ? b.diff : Math.max(0, b.diff - 1)) : 0, key, whole(b.secs, 360000) ? b.secs : null, b.perks);
      return !result ? json({ error: "slow down" }, 429) : json(result, result.error ? 401 : 200);
    }

    const from = await hash("ip:" + ip), best = whole(b.best, 500) ? b.best : 1;
    if (b.do === "me") { const me = await board.who(key); return json(me || { error: "signed out" }, me ? 200 : 401); }
    if (b.do === "save") { const perm = cleanPerm(b.perm), d = perm && await board.saveFor(key, perm, cleanAch(b.perm.h), typeof b.badge === "string" ? b.badge : null); return d ? json(d, d.error ? 429 : 200) : json({ error: "bad save" }, 400); }
    if (b.do === "del") return (await board.remove(key)) ? json({ ok: true }) : json({ error: "signed out" }, 401);
    if (b.do === "daily") { const d = await board.dailyStart(key); return json(d, d.error ? (d.error === "used" ? 409 : d.error === "slow down" ? 429 : 401) : 200); }
    if (b.do === "dscore") {
      if (typeof b.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(b.day) || !whole(b.level, 500) || !whole(b.squad, 100000)) return json({ error: "bad score" }, 400);
      const d = await board.dailyScore(key, b.day, b.level, b.squad, whole(b.secs, 360000) ? b.secs : null, b.done === true);
      return json(d, d.error ? 401 : 200);
    }
    if (b.do === "drop") {
      if (!whole(b.n, 1e12)) return json({ error: "bad request" }, 400);
      const d = await board.drop(key, b.n, typeof b.run === "string" && RUN.test(b.run) ? b.run : "");
      return json(d, d.error ? (d.error === "locked" ? 409 : 401) : 200);
    }
    if (b.do === "out") { await board.signOut(key); return json({ ok: true }); }
    const typed = typeof b.name === "string" ? b.name.normalize("NFKC").trim() : "", name = cleanName(typed.slice(0, 60)), id = name.toLowerCase();
    if (b.do === "new") {
      if (name.length < 2 || name !== typed.replace(/\s+/g, " ") || !id) return json({ error: "name" }, 400);
      const code = newCode(), token = newToken();
      const result = await board.signUp(id, name, await hash("code:" + id + ":" + code), await hash("token:" + token), from, best, cleanPerm(b.perm), cleanAch(b.perm?.h));
      return result.error ? json(result, result.error === "taken" ? 409 : 429) : json({ name, code, token, best });
    }
    if (b.do === "ren") {
      if (b.pay !== "gold") return json({ error: "old page" }, 400); // a page from when it cost Boss Tokens would show the wrong price
      if (name.length < 2 || name !== typed.replace(/\s+/g, " ")) return json({ error: "name" }, 400);
      const me = await board.who(key);
      if (!me) return json({ error: "signed out" }, 401);
      // the code is scrambled together with the name, so it has to be stored again. The browser sends the one it knows; if that is wrong or missing, the player gets a new one
      const was = me.name.toLowerCase(), old = typeof b.code === "string" && /^\d{6}$/.test(b.code) ? b.code : "", fresh = newCode();
      const result = await board.rename(key, name, from, await hash("code:" + was + ":" + old), await hash("code:" + id + ":" + old), await hash("code:" + id + ":" + fresh));
      return result.error ? json(result, { taken: 409, gold: 402, "signed out": 401, same: 400 }[result.error] || 429) : json({ name, code: result.kept ? old : fresh, perm: result.perm });
    }
    if (b.do === "in") {
      const code = typeof b.code === "string" ? b.code.replace(/\D/g, "") : "";
      if (!id || code.length !== 6) return json({ error: "no match" }, 401);
      const token = newToken();
      const result = await board.signIn(id, await hash("code:" + id + ":" + code), await hash("token:" + token), from, best);
      return result.error ? json(result, result.error === "no match" ? 401 : 429) : json({ ...result, token });
    }
    return json({ error: "bad request" }, 400);
  },
};

export class Scores extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS runs (run TEXT PRIMARY KEY, level INTEGER NOT NULL, squad INTEGER NOT NULL, at INTEGER NOT NULL)");
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "name")) this.sql.exec("ALTER TABLE runs ADD COLUMN name TEXT NOT NULL DEFAULT ''");
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "done")) this.sql.exec("ALTER TABLE runs ADD COLUMN done INTEGER NOT NULL DEFAULT 0");
    // 0 easy, 1 normal, 2 hard, 3 hardcore.
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "diff")) this.sql.exec("ALTER TABLE runs ADD COLUMN diff INTEGER NOT NULL DEFAULT 1");
    // seconds played; empty for runs from before it was kept
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "secs")) this.sql.exec("ALTER TABLE runs ADD COLUMN secs INTEGER");
    // 1 when the run had perks on or bought hearts with tokens. Those have their own lists
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "perk")) this.sql.exec("ALTER TABLE runs ADD COLUMN perk INTEGER NOT NULL DEFAULT 0");
    // 1 when the player took this run off the lists. The run itself is kept
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "gone")) this.sql.exec("ALTER TABLE runs ADD COLUMN gone INTEGER NOT NULL DEFAULT 0");
    // Jan 1 2027: every difficulty moved up one (old normal is easy now). Runs moved with it once; `was` keeps where they came from.
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "was")) {
      this.sql.exec("ALTER TABLE runs ADD COLUMN was INTEGER");
      this.sql.exec("UPDATE runs SET was = diff, diff = max(0, diff - 1)");
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL, best INTEGER NOT NULL DEFAULT 1, made INTEGER NOT NULL, seen INTEGER NOT NULL)");
    // one row per player per day. It is made when the try starts, so there is only ever one
    this.sql.exec("CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, player TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 0, squad INTEGER NOT NULL DEFAULT 0, secs INTEGER, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (day, player))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS keys (token TEXT PRIMARY KEY, player TEXT NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS tries (k TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL)");
    for (const [c, d] of [["won", "INTEGER NOT NULL DEFAULT 0"], ["rev", "INTEGER NOT NULL DEFAULT 0"], ["tree", "TEXT NOT NULL DEFAULT '{}'"], ["ach", "TEXT NOT NULL DEFAULT '{}'"], ["badge", "TEXT NOT NULL DEFAULT ''"], ["gold", "INTEGER NOT NULL DEFAULT 0"], ["relic", "INTEGER NOT NULL DEFAULT 0"]])
      if (!this.sql.exec("PRAGMA table_info(players)").toArray().some((q) => q.name === c)) this.sql.exec(`ALTER TABLE players ADD COLUMN ${c} ${d}`);
    this.sql.exec("UPDATE players SET relic = relic - relic % 4 WHERE relic % 4 > 0"); // no more pieces of a relic: only whole ones stay
    // whose run it is: set only when the run was sent by someone signed in, never from the name. Empty = a guest's, or from before accounts.
    // Once: runs under a claimed name sent after it was claimed needed that sign-in, so they can be linked. Older ones stay unlinked.
    if (!this.sql.exec("PRAGMA table_info(runs)").toArray().some((c) => c.name === "player")) {
      this.sql.exec("ALTER TABLE runs ADD COLUMN player TEXT NOT NULL DEFAULT ''");
      this.sql.exec("UPDATE runs SET player = lower(name) WHERE EXISTS (SELECT 1 FROM players p WHERE p.id = lower(runs.name) AND runs.at >= p.made)");
    }
    // Jan 1 2027: the owner's playtest scores, lost when he tried out Delete account, go back in as OG runs. Runs once.
    this.sql.exec("CREATE TABLE IF NOT EXISTS once (k TEXT PRIMARY KEY)");
    if (!this.sql.exec("SELECT 1 FROM once WHERE k = 'og-swilliams'").toArray().length) {
      ctx.storage.transactionSync(() => {
        for (const [diff, level, squad, secs] of [[0, 34, 2720, null], [0, 14, 518, null], [1, 2, 43, 108], [1, 1, 1, null], [3, 23, 1480, 1524], [3, 1, 98, 43]])
          this.sql.exec("INSERT INTO runs (run, level, squad, at, name, done, diff, secs) VALUES (?, ?, ?, ?, 'Swilliams', 1, ?, ?)", newToken().slice(0, 24), level, squad, Date.now(), diff, secs);
        this.sql.exec("INSERT INTO once (k) VALUES ('og-swilliams')");
      });
    }
    // Jan 1 2027: the one-time ad heart no longer moves a run to the Perks lists. Runs it had moved go back, once: all of them for a player
    // who owns no perks, or the top one for a player whose clean level 20 award shows it was clean before the heart.
    if (!this.sql.exec("SELECT 1 FROM once WHERE k = 'heart-clean'").toArray().length) {
      ctx.storage.transactionSync(() => {
        for (const { id, tree, ach } of this.sql.exec("SELECT id, tree, ach FROM players").toArray()) {
          const t = JSON.parse(tree);
          if (!t.ad) continue;
          const runs = this.sql.exec("SELECT run FROM runs WHERE player = ? AND perk = 1 AND diff < 3 AND level > 14 ORDER BY level DESC", id).toArray();
          const back = !Object.keys(t).some((k) => t[k] && !["used", "ad", "easy"].includes(k)) ? runs : ach.includes('"cl20"') ? runs.slice(0, 1) : [];
          for (const { run } of back) {
            this.sql.exec("UPDATE runs SET perk = 0 WHERE run = ?", run);
            this.sql.exec("INSERT OR IGNORE INTO once (k) VALUES (?)", "heart:" + run); // a page opened before this still reports it as a perk run
          }
        }
        this.sql.exec("INSERT INTO once (k) VALUES ('heart-clean')");
      });
    }
    this.on = new Map(); // in memory only: games open right now, by a random id, and when each last checked in
    this.hits = new Map(); // in memory only: posts per address in the current minute
  }

  // Counts the games that checked in within the last 75 seconds. 10 per address at most, so one person can't run the number up.
  active(id, ip, off) {
    const now = Date.now();
    for (const [k, v] of this.on) if (now - v.at > 75000) this.on.delete(k);
    if (off) this.on.delete(id);
    else if (this.on.has(id) || (this.on.size < 1000 && [...this.on.values()].filter((v) => v.ip === ip).length < 10)) this.on.set(id, { at: now, ip });
    return this.on.size;
  }

  top(run) {
    const [boards, perks] = [0, 1].map((perk) => [0, 1, 2, 3].map((diff) => {
      const rows = this.sql.exec("SELECT r.run, r.rowid AS n, r.level, r.squad, r.name, r.secs, coalesce(p.badge, '') AS badge, coalesce(json_extract(p.tree, '$.star'), 0) AS star, json_extract(p.ach, '$.l.w.u') AS uni FROM runs r LEFT JOIN players p ON p.id = r.player WHERE r.player <> '' AND r.gone = 0 AND r.diff = ? AND r.perk = ? ORDER BY r.level DESC, r.squad DESC, r.at ASC LIMIT 10", diff, perk).toArray();
      return { top: rows.map(({ run: _, ...q }) => q), me: run ? rows.findIndex((r) => r.run === run || r.run.startsWith(run + "-")) : -1 };
    }));
    // og: every run from before accounts, all modes in one list. Nothing new can land here
    const og = this.sql.exec("SELECT level, squad, name, secs, diff FROM runs WHERE player = '' ORDER BY level DESC, squad DESC, at ASC LIMIT 100").toArray();
    // the most gold in the bank, one row per player
    const gold = this.sql.exec("SELECT name, gold, badge, coalesce(json_extract(tree, '$.star'), 0) AS star, json_extract(ach, '$.l.w.u') AS uni FROM players WHERE gold > 0 ORDER BY gold DESC, seen ASC LIMIT 10").toArray();
    return { ...boards[1], boards, perks, og, gold, daily: this.daily(), ach: this.rarity() }; // boards: clean runs. top and me on their own are its normal list, for pages opened before there were more
  }

  // Achievements the player's own scores prove but that were never handed out, such as from runs before there were any.
  // Level ones need a run from level 1: clean runs and Hardcore always are, other perk runs may have skipped ahead.
  due(id) {
    const got = new Set(), have = this.perm(id).h.a;
    for (const { level, squad, diff, perk } of this.sql.exec("SELECT level, squad, diff, perk FROM runs WHERE player = ?", id)) {
      for (const n of [500, 1000, 2500]) if (squad >= n) got.add("m" + n);
      if (level >= 50 && diff === 2 && (!perk || have.l50)) got.add("h50"); // level 50 from level 1 was already proven
      if (perk && diff !== 3) continue;
      if (level >= 2) got.add("slick");
      if (level >= 10 && diff) got.add(["", "n10", "h10", "c10"][diff]);
      if (level >= 14) got.add("all");
      if (level >= 20 && diff === 3) got.add("c20");
      if (level >= 20 && !perk) got.add("cl20");
      if (level >= 26) got.add("l26");
      if (level >= 50) got.add("l50");
    }
    return [...ACH].filter((k) => got.has(k) && !have[k]);
  }

  // How many players there are and how many have each achievement. Counted at most every 30 seconds.
  // Every account counts. OG runs have no account, so they don't.
  rarity() {
    const now = Date.now();
    if (this.rare && now - this.rare.at < 30000) return this.rare.is;
    const c = {}, all = this.sql.exec("SELECT ach FROM players").toArray();
    for (const q of all) for (const id in cleanAch(JSON.parse(q.ach)).a) c[id] = (c[id] || 0) + 1;
    this.rare = { at: now, is: { n: all.length, c } };
    return this.rare.is;
  }

  // Counts one try and says whether it is still within the limit for this hour (or other span).
  allow(k, max, span = 3600000) {
    const now = Date.now();
    this.sql.exec("DELETE FROM tries WHERE until < ?", now);
    this.sql.exec("INSERT INTO tries (k, n, until) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1", k, now + span);
    return this.sql.exec("SELECT n FROM tries WHERE k = ?", k).one().n <= max;
  }

  keep(token, id) {
    const now = Date.now();
    this.sql.exec("INSERT INTO keys (token, player, at) VALUES (?, ?, ?)", token, id, now);
    this.sql.exec("DELETE FROM keys WHERE player = ?1 AND token NOT IN (SELECT token FROM keys WHERE player = ?1 ORDER BY at DESC LIMIT 10)", id); // ten devices
    this.sql.exec("UPDATE players SET seen = ? WHERE id = ?", now, id);
  }

  signUp(id, name, code, token, from, best, perm, ach) {
    if (this.sql.exec("SELECT 1 FROM players WHERE id = ?", id).toArray().length) return this.allow("look:" + from, 60) ? { error: "taken" } : { error: "slow down" };
    if (!this.allow("new:" + from, 20, 86400000)) return { error: "slow down" };
    const now = Date.now();
    this.sql.exec("INSERT INTO players (id, name, code, best, made, seen) VALUES (?, ?, ?, ?, ?, ?)", id, name, code, best, now, now);
    if (perm && perm.w <= 60) this.sql.exec("UPDATE players SET won = ?, rev = ?, tree = ?, gold = ?, relic = ? WHERE id = ?", perm.w, perm.v, JSON.stringify(perm.t), perm.g ?? 0, perm.r ?? 0, id);
    this.rare = null;
    if (ach) this.sql.exec("UPDATE players SET ach = ? WHERE id = ?", JSON.stringify(ach), id);
    this.keep(token, id);
    return {};
  }

  signIn(id, code, token, from, best) {
    // wrong codes are limited per name and per address, so 6 digits can't be guessed
    const byName = "name:" + id, byIp = "in:" + from;
    if (!this.allow(byIp, 20) || !this.allow(byName, 10)) return { error: "slow down" };
    const p = this.sql.exec("SELECT name, code, best FROM players WHERE id = ?", id).toArray()[0];
    if (!p || p.code !== code) return { error: "no match" };
    this.sql.exec("DELETE FROM tries WHERE k = ? OR k = ?", byName, byIp);
    this.keep(token, id);
    if (best > p.best) this.sql.exec("UPDATE players SET best = ? WHERE id = ?", best, id);
    return { name: p.name, best: Math.max(best, p.best), perm: this.perm(id), due: this.due(id) };
  }

  perm(id) {
    const p = this.sql.exec("SELECT won, rev, tree, ach, badge, gold, relic FROM players WHERE id = ?", id).one();
    return { w: p.won, v: p.rev, t: JSON.parse(p.tree), g: p.gold, r: p.relic, h: { ...cleanAch(JSON.parse(p.ach)), b: p.badge } };
  }

  who(token) {
    const p = token && this.sql.exec("SELECT p.id AS id, p.name AS name, p.best AS best FROM keys k JOIN players p ON p.id = k.player WHERE k.token = ?", token).toArray()[0];
    return p ? { name: p.name, best: p.best, perm: this.perm(p.id), due: this.due(p.id) } : null;
  }

  // The copy with more tokens found wins, then the one changed last, so an old browser can't undo newer progress.
  // Achievements are different: anything earned on either side stays earned, and the higher count wins.
  saveFor(token, n, ach, badge) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player;
    if (!id) return null;
    if (!this.allow("save:" + id, 200)) return { error: "slow down" };
    const o = this.perm(id);
    if (o.t.ad) n.t.ad = 1;
    if ((n.w > o.w || (n.w === o.w && n.v > o.v)) && n.w <= o.w + 25) this.sql.exec("UPDATE players SET won = ?, rev = ?, tree = ?, gold = ?, relic = ? WHERE id = ?", n.w, n.v, JSON.stringify(n.t), n.g ?? o.g, n.r ?? o.r, id);
    const h = { a: { ...o.h.a, ...ach.a }, k: { ...o.h.k }, d: { ...o.h.d }, x: { ...o.h.x }, y: { ...o.h.y } };
    if (ach.g || o.h.g) h.g = Math.max(ach.g || 0, o.h.g || 0);
    if (ach.l || o.h.l) h.l = { o: { ...o.h.l?.o, ...ach.l?.o }, w: ach.l && (n.w > o.w || n.w === o.w && n.v >= o.v) ? ach.l.w : o.h.l?.w || {} }; // owned looks add up, the newest save says what is worn
    for (const c of ["k", "d", "x", "y"]) for (const i in ach[c]) h[c][i] = Math.max(h[c][i] || 0, ach[c][i]);
    if (JSON.stringify(h) !== JSON.stringify({ a: o.h.a, k: o.h.k, d: o.h.d, x: o.h.x, y: o.h.y, ...(o.h.g ? { g: o.h.g } : {}), ...(o.h.l ? { l: o.h.l } : {}) })) this.rare = null, this.sql.exec("UPDATE players SET ach = ? WHERE id = ?", JSON.stringify(h), id);
    if (badge !== null && (badge === "" || h.a[badge])) this.sql.exec("UPDATE players SET badge = ? WHERE id = ?", badge, id);
    return { perm: this.perm(id) };
  }

  // The player asked to be deleted: the account, its keys on every device, and every run made while signed in to it. Never by name: a name can have been on someone else's runs first.
  remove(token) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player;
    if (!id) return false; // id is never empty here, so OG runs (player = '') are out of reach
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM runs WHERE player = ?", id);
      this.sql.exec("DELETE FROM daily WHERE player = ?", id);
      this.sql.exec("DELETE FROM keys WHERE player = ?", id);
      this.sql.exec("DELETE FROM tries WHERE k = ? OR k = ?", "name:" + id, "save:" + id);
      this.sql.exec("DELETE FROM players WHERE id = ?", id);
      this.rare = null;
    });
    return true;
  }

  // A new name, paid in gold. The account, its keys and its scores move to it in one go; OG runs stay as they are. The old name is free again.
  rename(token, name, from, oldHash, keepHash, newHash) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player, to = name.toLowerCase();
    if (!id) return { error: "signed out" };
    if (!this.allow("look:" + from, 60)) return { error: "slow down" };
    const p = this.sql.exec("SELECT name, code FROM players WHERE id = ?", id).one();
    if (p.name === name) return { error: "same" };
    if (to !== id && this.sql.exec("SELECT 1 FROM players WHERE id = ?", to).toArray().length) return { error: "taken" };
    const o = this.perm(id);
    if ((o.g || 0) < RENAME) return { error: "gold" };
    const kept = p.code === oldHash;
    o.g -= RENAME;
    o.v++;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE players SET id = ?, name = ?, code = ?, rev = ?, gold = ? WHERE id = ?", to, name, kept ? keepHash : newHash, o.v, o.g, id);
      this.sql.exec("UPDATE keys SET player = ? WHERE player = ?", to, id);
      this.sql.exec("UPDATE runs SET player = ?, name = ? WHERE player = ?", to, name, id);
      this.sql.exec("UPDATE daily SET player = ? WHERE player = ?", to, id);
    });
    return { kept, perm: o };
  }

  // Today's list, and who won the last day anyone played before it
  daily() {
    const day = today(), list = "SELECT p.name AS name, d.level AS level, d.squad AS squad, d.secs AS secs, d.done AS done, p.badge AS badge, coalesce(json_extract(p.tree, '$.star'), 0) AS star, json_extract(p.ach, '$.l.w.u') AS uni FROM daily d JOIN players p ON p.id = d.player WHERE d.level > 0 AND ", by = " ORDER BY d.level DESC, d.squad DESC, d.secs ASC, d.at ASC LIMIT ";
    return { day, top: this.sql.exec(list + "d.day = ?" + by + "50", day).toArray(), last: this.sql.exec(list + "d.day = (SELECT max(day) FROM daily WHERE day < ? AND level > 0)" + by + "1", day).toArray()[0] || null };
  }

  // Starts today's try. A second one is refused, except within a minute of a start that got no score, in case the answer never arrived
  dailyStart(token) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player, day = today(), now = Date.now();
    if (!id) return { error: "signed out" };
    if (!this.allow("daily:" + id, 60)) return { error: "slow down" };
    const old = this.sql.exec("SELECT level, done, at FROM daily WHERE day = ? AND player = ?", day, id).toArray()[0];
    if (old && (old.level || old.done || now - old.at > 60000)) return { error: "used", ...this.top("") };
    this.sql.exec("INSERT OR IGNORE INTO daily (day, player, at) VALUES (?, ?, ?)", day, id, now);
    return this.top("");
  }

  dailyScore(token, day, level, squad, secs, done) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player;
    if (!id) return { error: "signed out" };
    const old = this.sql.exec("SELECT level, done FROM daily WHERE day = ? AND player = ?", day, id).toArray()[0];
    if (old && !old.done && level <= old.level + 3) this.sql.exec("UPDATE daily SET level = max(level, ?), squad = max(squad, ?), secs = max(coalesce(secs, 0), ?), done = ? WHERE day = ? AND player = ?", level, squad, secs ?? 0, done ? 1 : 0, day, id);
    return this.top("");
  }

  // Takes one of the player's own runs off the lists. The first three places of every list are locked. OG runs have no player, so they can't be reached.
  drop(token, n, run) {
    const id = token && this.sql.exec("SELECT player FROM keys WHERE token = ?", token).toArray()[0]?.player;
    if (!id) return { error: "signed out" };
    const q = this.sql.exec("SELECT level, squad, at, diff, perk FROM runs WHERE rowid = ? AND player = ? AND gone = 0", n, id).toArray()[0];
    if (q) {
      const above = this.sql.exec("SELECT count(*) AS n FROM runs WHERE player <> '' AND gone = 0 AND diff = ?1 AND perk = ?2 AND (level > ?3 OR (level = ?3 AND (squad > ?4 OR (squad = ?4 AND at < ?5))))", q.diff, q.perk, q.level, q.squad, q.at).one().n;
      if (above < 3) return { error: "locked" };
      this.sql.exec("UPDATE runs SET gone = 1 WHERE rowid = ? AND player = ?", n, id);
    }
    return this.top(run);
  }

  signOut(token) {
    if (token) this.sql.exec("DELETE FROM keys WHERE token = ?", token);
  }

  add(run, level, squad, name, ip, done, diff, token, secs, perks) {
    const now = Date.now(), minute = Math.floor(now / 60000);
    if (this.minute !== minute) { this.minute = minute; this.hits.clear(); }
    const n = (this.hits.get(ip) || 0) + 1;
    this.hits.set(ip, n);
    if (n > 20) return null;

    // no guests: a score has to come from a signed-in player, goes under that player's name, and stays theirs
    const who = token ? this.sql.exec("SELECT p.id AS id, p.name AS name, p.tree AS tree FROM keys k JOIN players p ON p.id = k.player WHERE k.token = ?", token).toArray()[0] : null;
    if (!who) return { error: "signed out" };

    // A run climbs a level at a time, so a big jump is not real play. The first report can be higher: older saves join mid-run.
    const find = () => this.sql.exec("SELECT level, squad, done, player FROM runs WHERE run = ?", run).toArray()[0];
    let old = find();
    // OG runs never change, move or get an owner. Someone who goes on with one after signing in gets a line of their own beside it.
    if (old && !old.player) { run = this.sql.exec("SELECT run FROM runs WHERE player = ? AND substr(run, 1, 25) = ?", who.id, run + "-").toArray()[0]?.run || run + "-" + who.id; old = find(); }
    if (old?.player && old.player !== who.id) return this.top(run);
    if (old?.done) return this.top(run); // the run is over: its score and name are locked
    if (level > (old ? old.level + 3 : 60)) return this.top(run);
    this.sql.exec(
      "INSERT INTO runs (run, level, squad, at, diff) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(run) DO UPDATE SET level = max(level, ?2), squad = max(squad, ?3), at = CASE WHEN ?2 > level OR ?3 > squad THEN ?4 ELSE at END",
      run, level, squad, now, diff,
    );
    if (secs) this.sql.exec("UPDATE runs SET secs = max(coalesce(secs, 0), ?) WHERE run = ?", secs, run);
    // pages from before the two lists don't say: go by what the player owns
    const owns = () => Object.keys(JSON.parse(who.tree)).some((k) => k !== "used" && k !== "ad" && k !== "easy" && k !== "star");
    const heart = level < 54 && this.sql.exec("SELECT 1 FROM once WHERE k = ?", "heart:" + run).toArray().length;
    if (!heart && (perks === true || (perks === undefined && owns()))) this.sql.exec("UPDATE runs SET perk = 1 WHERE run = ?", run);
    this.sql.exec("UPDATE runs SET name = ?, player = ? WHERE run = ?", who.name, who.id, run);
    this.sql.exec("UPDATE players SET best = max(best, ?), seen = ? WHERE id = ?", level, now, who.id);
    if (done) this.sql.exec("UPDATE runs SET done = 1 WHERE run = ?", run);
    // finished test runs go now, ones left open go after a day
    this.sql.exec("DELETE FROM runs WHERE player <> '' AND lower(name) = ?1 AND (done = 1 OR at < ?2)", TEST, now - 86400000);
    // keep the table small
    this.sql.exec("DELETE FROM runs WHERE player <> '' AND at < ?1 AND run NOT IN (SELECT run FROM (SELECT run, row_number() OVER (PARTITION BY diff, perk ORDER BY level DESC, squad DESC, at ASC) AS n FROM runs WHERE player <> '') WHERE n <= 100)", now - 3 * 86400000);
    return this.top(run);
  }
}
