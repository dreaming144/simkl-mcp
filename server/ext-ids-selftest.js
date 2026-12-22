#!/usr/bin/env node
/**
 * DRE-283 self-test: ext_ids (TMDB / MAL) on reads and use_tmdb_seasons on history writes.
 * Fully offline: spawns a COPY of server/index.js over stdio with DUMMY credentials, a temp
 * PLUGIN_DATA dir, and SIMKL_API_BASE pointed at a loopback mock http server.
 * Never touches the real .env.local and never contacts api.simkl.com.
 * Run: node server/ext-ids-selftest.js
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
const DUMMY_AT = "simkl_at_" + "A1b2C3d4".repeat(4) + "Zz9";
const DUMMY_RT = "simkl_rt_" + "Q9w8E7r6".repeat(4) + "Yy1";

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? " :: " + extra : ""}`);
  }
}

/** Order-insensitive JSON comparison helper. */
function canon(v) {
  return JSON.stringify(v, (k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.keys(x).sort().map((kk) => [kk, x[kk]]))
      : x
  );
}

// ---- canned Simkl payloads (from https://api.simkl.org/conventions/standard-media-objects) ----
const TV = {
  title: "Example Show",
  ids: { simkl: 1357, tmdb: "74321" },
  ext_ids: {
    tmdb: [
      { ext_id: "74321", seasons: [[9, 11]], episodes: null, ext_seasons: [[1, 3]], ext_episodes: null },
      { ext_id: "74321", seasons: [0], episodes: [12], ext_seasons: [0], ext_episodes: [1] },
    ],
  },
};
const TV_NULL = { title: "No Ext Ids", ids: { simkl: 999 }, ext_ids: null };
const ANIME = {
  title: "Example Anime",
  ids: { simkl: 910, mal: "12345" },
  ext_ids: {
    mal: [{ ext_id: "12345", seasons: [[1, 2]], episodes: null, ext_seasons: null, ext_episodes: null }],
  },
};
const TV_EPS = [
  { number: 1, season: 1, title: "Ep 1", tmdb: { season: 9, episode: 1 } },
  { number: 2, season: 1, title: "Ep 2", tmdb: null },
];
const ANIME_EPS = [
  { number: 1, season: 1, title: "Ep 1", tmdb: { season: 1, episode: 5 } },
  { number: 2, season: 1, title: "Ep 2", tmdb: null },
];

// ---- mock Simkl ----------------------------------------------------------
// Records the FULL request URL (path + query string) so query forwarding can be asserted.
const hits = [];
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    hits.push({ method: req.method, path: u.pathname, search: u.search, url: req.url, body, auth: req.headers.authorization || null });
    const send = (code, obj, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET") {
      if (u.pathname === "/tv/1357") return send(200, TV);
      if (u.pathname === "/tv/999") return send(200, TV_NULL);
      if (u.pathname === "/anime/910") return send(200, ANIME);
      if (u.pathname === "/tv/episodes/1357") return send(200, TV_EPS);
      if (u.pathname === "/anime/episodes/910") return send(200, ANIME_EPS);
      if (u.pathname.startsWith("/sync/all-items/")) {
        const extended = (u.searchParams.get("extended") || "").split(",").map((x) => x.trim());
        const withExtIds = extended.includes("full_seasons_tmdb");
        return send(200, { anime: [{ ids: { simkl: 1 }, ext_ids: withExtIds ? TV.ext_ids : null }] });
      }
    }
    if (u.pathname === "/sync/history" || u.pathname === "/sync/history/remove") {
      return send(201, { added: { shows: 1 } });
    }
    return send(404, { error: "not_found" });
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${mock.address().port}`;

const queryOf = (hit, key) => new URLSearchParams(hit.search || "").get(key);
const hitsFor = (from, pathname) => hits.slice(from).filter((h) => h.path === pathname);

// ---- stdio client --------------------------------------------------------
function startServer(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simkl-extids-"));
  // Run a COPY of the server from a temp tree so the plugin root (and the real .env.local) can never be touched.
  const tree = path.join(dir, "tree");
  fs.mkdirSync(path.join(tree, "server"), { recursive: true });
  fs.copyFileSync(SERVER, path.join(tree, "server", "index.js"));
  fs.copyFileSync(path.join(path.dirname(SERVER), "package.json"), path.join(tree, "server", "package.json"));
  const child = spawn(process.execPath, [path.join(tree, "server", "index.js")], {
    env: {
      PATH: process.env.PATH,
      PLUGIN_DATA: dir,
      SIMKL_CLIENT_ID: "dummy-client-id",
      SIMKL_API_BASE: BASE,
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  let allOut = "";
  let allErr = "";
  const waiters = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    allOut += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (waiters.has(m.id)) {
        waiters.get(m.id)(m);
        waiters.delete(m.id);
      }
    }
  });
  child.stderr.on("data", (d) => (allErr += d));
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result.content.map((c) => c.text).join("\n");
    let json = null;
    try {
      json = JSON.parse(r.result.content[0].text);
    } catch (_) {}
    return { isError: !!r.result.isError, text, json };
  };
  const initialize = () =>
    rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  return { child, dir, rpc, call, initialize, out: () => allOut, err: () => allErr, stop: () => child.kill() };
}

// =========================================================================
// A. Read side: ext_ids + per-episode tmdb
// =========================================================================
{
  const s = startServer({ SIMKL_ACCESS_TOKEN: DUMMY_AT, SIMKL_SCOPE: "media:read media:write" });
  await s.initialize();
  const tools = (await s.rpc("tools/list", {})).result.tools;
  const tool = (n) => tools.find((t) => t.name === n);

  // A1. extended schema accepts full_seasons_tmdb
  const extSchema = tool("simkl_get_all_items").inputSchema.properties.extended || {};
  check(
    "A1 get_all_items extended schema permits full_seasons_tmdb",
    !Array.isArray(extSchema.enum) || extSchema.enum.includes("full_seasons_tmdb"),
    JSON.stringify(extSchema.enum)
  );

  // A2. extended=full_seasons_tmdb is accepted and forwarded
  let n = hits.length;
  let r = await s.call("simkl_get_all_items", { type: "anime", extended: "full_seasons_tmdb" });
  let h = hitsFor(n, "/sync/all-items/anime/all");
  check(
    "A2 extended=full_seasons_tmdb accepted and reaches the API",
    !r.isError && h.length === 1 && queryOf(h[0], "extended") === "full_seasons_tmdb",
    r.text.slice(0, 100)
  );

  // A3. comma-combined extended is accepted and forwarded
  n = hits.length;
  r = await s.call("simkl_get_all_items", { type: "anime", extended: "full,full_seasons_tmdb" });
  h = hitsFor(n, "/sync/all-items/anime/all");
  check(
    "A3 extended=full,full_seasons_tmdb accepted and reaches the API",
    !r.isError && h.length === 1 && queryOf(h[0], "extended") === "full,full_seasons_tmdb",
    r.text.slice(0, 100)
  );

  // A4. an invalid extended value is still rejected
  n = hits.length;
  r = await s.call("simkl_get_all_items", { type: "anime", extended: "bogus" });
  check("A4 invalid extended=bogus still rejected", r.isError && r.json && r.json.error === "INVALID_ARGS" && hits.length === n);

  // A5. ext_ids preserved exactly + descriptions document it
  r = await s.call("simkl_get_tv", { id: 1357 });
  check("A5 get_tv preserves ext_ids exactly", canon(r.json && r.json.ext_ids) === canon(TV.ext_ids), r.text.slice(0, 120));
  check("A5b get_tv description mentions ext_ids", /ext_ids/.test(tool("simkl_get_tv").description));
  check("A5c get_anime description mentions ext_ids", /ext_ids/.test(tool("simkl_get_anime").description));
  check("A5d get_all_items description mentions ext_ids", /ext_ids/.test(tool("simkl_get_all_items").description));
  check("A5e get_tv_episodes description mentions the per-episode tmdb block", /tmdb/i.test(tool("simkl_get_tv_episodes").description));
  check("A5f get_anime_episodes description mentions the per-episode tmdb block", /tmdb/i.test(tool("simkl_get_anime_episodes").description));

  // A6. per-episode tmdb blocks are preserved (null included)
  r = await s.call("simkl_get_anime_episodes", { id: 910 });
  check(
    "A6 anime episodes keep every per-episode tmdb block",
    Array.isArray(r.json) && canon(r.json.map((e) => (e.tmdb === undefined ? null : e.tmdb))) === canon(ANIME_EPS.map((e) => e.tmdb)),
    r.text.slice(0, 120)
  );

  // A7. ext_ids null is passed through unchanged
  r = await s.call("simkl_get_tv", { id: 999 });
  check("A7 null ext_ids passed through unchanged", r.json && r.json.ext_ids === null && r.json.title === TV_NULL.title, r.text.slice(0, 120));

  s.stop();
}

// =========================================================================
// B. Write side: use_tmdb_seasons on history writes
// =========================================================================
{
  const s = startServer({ SIMKL_ACCESS_TOKEN: DUMMY_AT, SIMKL_SCOPE: "media:read media:write" });
  await s.initialize();
  const tools = (await s.rpc("tools/list", {})).result.tools;
  const tool = (n) => tools.find((t) => t.name === n);

  // B8. schemas/descriptions document use_tmdb_seasons
  const documents = (n) => /use_tmdb_seasons/.test(tool(n).description + " " + JSON.stringify(tool(n).inputSchema));
  check("B8 add_history documents use_tmdb_seasons", documents("simkl_add_history"));
  check("B8b remove_history documents use_tmdb_seasons", documents("simkl_remove_history"));

  const ITEM = { ids: { tmdb: "74321" }, use_tmdb_seasons: true, seasons: [{ number: 3, episodes: [{ number: 18 }] }] };

  // B9. two-phase gate still applies: preview + token, nothing sent
  let n = hits.length;
  let r = await s.call("simkl_add_history", { shows: [ITEM] });
  const tok = r.json && r.json.confirmToken;
  check(
    "B9 add_history first call previews with a token and sends nothing",
    r.json && r.json.error === "WRITE_CONFIRMATION_REQUIRED" && typeof tok === "string" && tok.startsWith("ct_") && hits.length === n
  );

  // B10. preview calls out TMDB numbering for the item
  check("B10 preview flags TMDB numbering for use_tmdb_seasons item", /TMDB/.test(r.text), r.text.slice(0, 160));

  // B11. confirmed add forwards the flag, seasons and ids.tmdb untouched
  n = hits.length;
  r = await s.call("simkl_add_history", { shows: [ITEM], confirmToken: tok, userConfirmed: true });
  const sentAdd = hitsFor(n, "/sync/history").length === 1 ? JSON.parse(hitsFor(n, "/sync/history")[0].body) : null;
  check(
    "B11 confirmed add forwards ids.tmdb + seasons + use_tmdb_seasons",
    !r.isError &&
      sentAdd &&
      sentAdd.shows[0].ids.tmdb === "74321" &&
      sentAdd.shows[0].use_tmdb_seasons === true &&
      canon(sentAdd.shows[0].seasons) === canon([{ number: 3, episodes: [{ number: 18 }] }]),
    r.text.slice(0, 120)
  );

  // B11b. confirmed remove forwards the flag too
  let rr = await s.call("simkl_remove_history", { shows: [ITEM] });
  const rtok = rr.json && rr.json.confirmToken;
  n = hits.length;
  rr = await s.call("simkl_remove_history", { shows: [ITEM], confirmToken: rtok, userConfirmed: true, deleteConfirmed: true });
  const sentRm = hitsFor(n, "/sync/history/remove").length === 1 ? JSON.parse(hitsFor(n, "/sync/history/remove")[0].body) : null;
  check(
    "B11b confirmed remove forwards use_tmdb_seasons + ids.tmdb",
    !rr.isError && sentRm && sentRm.shows[0].use_tmdb_seasons === true && sentRm.shows[0].ids.tmdb === "74321",
    rr.text.slice(0, 120)
  );

  // B12. use_tmdb_seasons without ids.tmdb is rejected, nothing sent
  n = hits.length;
  r = await s.call("simkl_add_history", {
    shows: [{ ids: { simkl: 5 }, use_tmdb_seasons: true, seasons: [{ number: 1, episodes: [{ number: 1 }] }] }],
  });
  check(
    "B12 use_tmdb_seasons without ids.tmdb rejected",
    r.isError && r.json && r.json.error === "INVALID_INPUT" && hits.length === n,
    r.text.slice(0, 120)
  );

  // B13. non-boolean use_tmdb_seasons is rejected
  n = hits.length;
  r = await s.call("simkl_add_history", {
    shows: [{ ids: { tmdb: "74321" }, use_tmdb_seasons: "yes", seasons: [{ number: 1, episodes: [{ number: 1 }] }] }],
  });
  check(
    "B13 non-boolean use_tmdb_seasons rejected",
    r.isError && r.json && r.json.error === "INVALID_INPUT" && hits.length === n,
    r.text.slice(0, 120)
  );

  // B14. only shows/anime items may carry it: a movie item is rejected
  n = hits.length;
  r = await s.call("simkl_add_history", { movies: [{ ids: { tmdb: "74321" }, use_tmdb_seasons: true }] });
  check(
    "B14 movie item with use_tmdb_seasons rejected",
    r.isError && r.json && r.json.error === "INVALID_INPUT" && hits.length === n,
    r.text.slice(0, 120)
  );

  // B15. backward compatibility: no flag -> no TMDB note, body forwarded unchanged
  const PLAIN = { shows: [{ ids: { simkl: 5 }, seasons: [{ number: 1, episodes: [{ number: 1 }, { number: 2 }] }] }] };
  r = await s.call("simkl_add_history", PLAIN);
  check("B15 plain preview has no TMDB note", r.json && !/tmdb/i.test(JSON.stringify(r.json.preview)), r.text.slice(0, 120));
  const pt = r.json.confirmToken;
  n = hits.length;
  r = await s.call("simkl_add_history", { ...PLAIN, confirmToken: pt, userConfirmed: true });
  const sentPlain = hitsFor(n, "/sync/history").length === 1 ? JSON.parse(hitsFor(n, "/sync/history")[0].body) : null;
  check("B15b plain body forwarded unchanged", !r.isError && canon(sentPlain) === canon(PLAIN), r.text.slice(0, 120));

  // B16. use_tmdb_seasons:false is accepted and forwarded (no TMDB id required)
  const FALSE_ITEM = { ids: { simkl: 5 }, use_tmdb_seasons: false, seasons: [{ number: 2, episodes: [{ number: 5 }] }] };
  r = await s.call("simkl_add_history", { shows: [FALSE_ITEM] });
  check("B16 use_tmdb_seasons:false accepted", r.json && r.json.error === "WRITE_CONFIRMATION_REQUIRED", r.text.slice(0, 120));
  const ft = r.json.confirmToken;
  n = hits.length;
  r = await s.call("simkl_add_history", { shows: [FALSE_ITEM], confirmToken: ft, userConfirmed: true });
  const sentFalse = hitsFor(n, "/sync/history").length === 1 ? JSON.parse(hitsFor(n, "/sync/history")[0].body) : null;
  check(
    "B16b use_tmdb_seasons:false forwarded unchanged",
    !r.isError && sentFalse && sentFalse.shows[0].use_tmdb_seasons === false,
    r.text.slice(0, 120)
  );

  s.stop();
}

mock.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
