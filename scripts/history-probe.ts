// =============================================================================
//  History probe (player report, 2026-12-07): how much of a player's history each
//  source can give and which fields old matches still carry.
//    wide   - OpenDota /players/{id}/matches (Valve's basic data, all time)
//    middle - STRATZ (parsed matches: positions, lanes, events)
//    deep   - our own replay parse (< 14 days; not probed here)
//  The player is the STRATZ token's owner (read from the token, no call).
//  Logs and the job summary carry counts, shares and flags only: no match ids, no
//  account ids, no names, no dates finer than a year. Nothing is stored or pushed.
// =============================================================================

import { appendFileSync } from "node:fs";
import { OD, ownerOf } from "./replay-lib.js";
import { matchMeQuery } from "../src/stratz-queries.js";

const STRATZ = "https://api.stratz.com/graphql";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines: string[] = [];
const out = (s = ""): void => {
  console.log(s);
  lines.push(s);
};
const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : "-");

let lastStratz = 0;
let stratzCalls = 0;
async function gql<T>(query: string): Promise<T | undefined> {
  const token = process.env.STRATZ_TOKEN;
  if (!token || ++stratzCalls > 40) return undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const wait = lastStratz + 900 - Date.now();
    if (wait > 0) await sleep(wait);
    lastStratz = Date.now();
    const res = await fetch(STRATZ, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "user-agent": "STRATZ_API" },
      body: JSON.stringify({ query }),
    }).catch(() => undefined);
    if (!res) continue;
    const text = await res.text();
    const ipFree = res.status === 403 ? /IP Address[\s\S]*?at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC/.exec(text) : null;
    if (ipFree) {
      const ms = Math.min(16 * 60_000, Math.max(5_000, Date.parse(`${ipFree[1]!.replace(" ", "T")}Z`) + 10_000 - Date.now()));
      console.log(`STRATZ: IP slot busy, waiting ${Math.round(ms / 1000)} s`);
      await sleep(ms);
      continue;
    }
    if (res.status === 429) {
      await sleep(20_000 * attempt);
      continue;
    }
    if (!res.ok) {
      console.log(`STRATZ HTTP ${res.status}`);
      return undefined;
    }
    const body = JSON.parse(text) as { data?: T; errors?: Array<{ message: string }> };
    if (body.errors?.length) console.log(`STRATZ errors: ${body.errors.length} (${body.errors[0]!.message.slice(0, 120).replace(/\d{6,}/g, "#")})`);
    return body.data;
  }
  return undefined;
}

let lastOd = 0;
async function od<T>(path: string): Promise<T | undefined> {
  const wait = lastOd + 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastOd = Date.now();
  const r = await fetch(`${OD}${path}`).catch(() => undefined);
  if (!r?.ok) {
    console.log(`OpenDota HTTP ${r?.status ?? "error"}`);
    return undefined;
  }
  return (await r.json()) as T;
}

/** what a value holds, without its content: null / empty / "n items" / "set". */
function shape(v: unknown): string {
  if (v === null || v === undefined) return "-";
  if (Array.isArray(v)) return v.length ? `${v.length}` : "0";
  if (typeof v === "object") return Object.keys(v as object).length ? "obj" : "{}";
  return "set";
}

const FIELDS = [
  "hero_id", "kills", "deaths", "assists", "last_hits", "denies", "gold_per_min", "xp_per_min", "hero_damage", "tower_damage",
  "hero_healing", "duration", "start_time", "version", "lane", "lane_role", "is_roaming", "party_size", "average_rank",
  "lobby_type", "game_mode", "item_0", "item_1", "item_2", "item_3", "item_4", "item_5", "leaver_status", "player_slot", "radiant_win",
] as const;

type OdRow = Partial<Record<(typeof FIELDS)[number], number | boolean | null>> & { match_id: number };

const OD_PLAYER_KEYS = [
  "lh_t", "dn_t", "gold_t", "xp_t", "times", "purchase_log", "kills_log", "obs_log", "sen_log", "obs_left_log", "runes_log", "buyback_log",
  "lane_pos", "lane", "lane_role", "is_roaming", "lane_efficiency_pct", "benchmarks", "damage_targets", "damage_taken", "killed", "killed_by",
  "item_uses", "ability_uses", "actions", "teamfight_participation", "stuns", "camps_stacked", "obs_placed", "sen_placed", "life_state_dead",
  "hero_damage", "last_hits", "gold_per_min", "item_0", "rank_tier",
];

async function main(): Promise<void> {
  const owner = Number(process.env.OWNER_ID || 0) || ownerOf(process.env.STRATZ_TOKEN ?? "");
  if (!owner) throw new Error("no owner: STRATZ_TOKEN has no SteamId");
  const now = Date.now() / 1000;
  out("# History probe (counts only)");
  out();

  // ---------- wide: OpenDota, all time ----------
  const project = FIELDS.map((f) => `project=${f}`).join("&");
  const rows = (await od<OdRow[]>(`/players/${owner}/matches?significant=0&${project}`)) ?? [];
  out(`## OpenDota /players/{owner}/matches`);
  out(`- matches: ${rows.length}`);
  const byYear = new Map<number, number>();
  const byMode = new Map<string, number>();
  for (const r of rows) {
    const y = new Date(Number(r.start_time ?? 0) * 1000).getUTCFullYear();
    byYear.set(y, (byYear.get(y) ?? 0) + 1);
    const k = `lobby ${r.lobby_type ?? "?"} / mode ${r.game_mode ?? "?"}`;
    byMode.set(k, (byMode.get(k) ?? 0) + 1);
  }
  out(`- by year: ${[...byYear].sort((a, b) => a[0] - b[0]).map(([y, n]) => `${y}: ${n}`).join(", ")}`);
  out(`- by lobby/mode (top 8): ${[...byMode].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k}: ${n}`).join("; ")}`);
  const ranked = rows.filter((r) => r.lobby_type === 7);
  out(`- ranked (lobby 7): ${ranked.length}`);
  out(`- field fill (non-null), all / ranked:`);
  for (const f of FIELDS) {
    const all = rows.filter((r) => r[f] !== null && r[f] !== undefined).length;
    const rk = ranked.filter((r) => r[f] !== null && r[f] !== undefined).length;
    out(`  - ${f}: ${pct(all, rows.length)} / ${pct(rk, ranked.length)}`);
  }
  const parsedByYear = new Map<number, [number, number]>();
  for (const r of rows) {
    const y = new Date(Number(r.start_time ?? 0) * 1000).getUTCFullYear();
    const e = parsedByYear.get(y) ?? [0, 0];
    e[0]++;
    if (r.version !== null && r.version !== undefined) e[1]++;
    parsedByYear.set(y, e);
  }
  out(`- parsed by OpenDota (version set) by year: ${[...parsedByYear].sort((a, b) => a[0] - b[0]).map(([y, [n, p]]) => `${y}: ${p}/${n}`).join(", ")}`);
  const lastYear = rows.filter((r) => now - Number(r.start_time ?? 0) < 365 * 86400);
  out(`- last 365 days: ${lastYear.length} matches, ranked ${lastYear.filter((r) => r.lobby_type === 7).length}`);
  out();

  // three ranked matches of different ages (≈1 month, ≈6 months, ≈2 years)
  const pool = ranked.length >= 3 ? ranked : rows;
  const pick = (days: number): { row: OdRow; label: string } | undefined => {
    let best: OdRow | undefined;
    for (const r of pool) {
      const d = Math.abs(now - Number(r.start_time ?? 0) - days * 86400);
      if (!best || d < Math.abs(now - Number(best.start_time ?? 0) - days * 86400)) best = r;
    }
    if (!best) return undefined;
    const age = Math.round((now - Number(best.start_time ?? 0)) / 86400);
    return { row: best, label: age < 60 ? `~${age} d` : age < 700 ? `~${Math.round(age / 30)} mo` : `~${(age / 365).toFixed(1)} y` };
  };
  const samples = [pick(30), pick(180), pick(730)].filter((x): x is { row: OdRow; label: string } => !!x);
  const seen = new Set<number>();
  const uniq = samples.filter((s) => !seen.has(s.row.match_id) && seen.add(s.row.match_id));

  out(`## OpenDota /matches/{id}: your player's keys (n = items, set, - = missing)`);
  for (const s of uniq) {
    const m = await od<{ version?: number | null; replay_url?: string; players?: Array<Record<string, unknown>>; teamfights?: unknown; objectives?: unknown }>(`/matches/${s.row.match_id}`);
    if (!m) {
      out(`- ${s.label}: not returned`);
      continue;
    }
    const me = m.players?.find((p) => Number(p.account_id) === owner);
    out(`- ${s.label}: match version ${shape(m.version)}, replay_url ${shape(m.replay_url)}, teamfights ${shape(m.teamfights)}, objectives ${shape(m.objectives)}, player ${me ? "found" : "NOT found"}`);
    if (me) out(`  - ${OD_PLAYER_KEYS.map((k) => `${k} ${shape(me[k])}`).join(" · ")}`);
  }
  out();

  // ---------- middle: STRATZ ----------
  out(`## STRATZ`);
  const pl = await gql<{ player: { matchCount?: number; steamAccount?: { isAnonymous?: boolean; seasonRank?: number } } | null }>(
    `{ player(steamAccountId: ${owner}) { matchCount steamAccount { isAnonymous seasonRank } } }`,
  );
  out(`- player: ${pl?.player ? "found" : "NOT found"}, matchCount ${pl?.player?.matchCount ?? "?"}, anonymous ${pl?.player?.steamAccount?.isAnonymous ?? "?"}, rank ${pl?.player?.steamAccount?.seasonRank ?? "?"}`);
  // matches in pages of 100 (the API's page size), up to 5 pages: how many are parsed, by year
  const sm: Array<{ startDateTime?: number; parsedDateTime?: number | null; lobbyType?: string }> = [];
  for (let skip = 0; skip < 500; skip += 100) {
    const r = await gql<{ player: { matches: typeof sm } | null }>(
      `{ player(steamAccountId: ${owner}) { matches(request: {take: 100, skip: ${skip}}) { startDateTime parsedDateTime lobbyType } } }`,
    );
    const page = r?.player?.matches ?? [];
    sm.push(...page);
    if (page.length < 100) break;
  }
  const sy = new Map<number, [number, number]>();
  for (const m of sm) {
    const y = new Date(Number(m.startDateTime ?? 0) * 1000).getUTCFullYear();
    const e = sy.get(y) ?? [0, 0];
    e[0]++;
    if (m.parsedDateTime) e[1]++;
    sy.set(y, e);
  }
  out(`- matches returned (up to 500): ${sm.length}, parsed ${sm.filter((m) => m.parsedDateTime).length}`);
  out(`- parsed / returned by year: ${[...sy].sort((a, b) => a[0] - b[0]).map(([y, [n, p]]) => `${y}: ${p}/${n}`).join(", ")}`);
  out();
  out(`## STRATZ, the same sample matches (flags / lengths)`);
  for (const s of uniq) {
    const id = s.row.match_id;
    const sum = await gql<{ match: { parsedDateTime?: number | null; bottomLaneOutcome?: string | null; midLaneOutcome?: string | null; topLaneOutcome?: string | null; players?: Array<{ position?: string | null; lane?: string | null; role?: string | null; imp?: number | null }> } | null }>(
      `{ match(id: ${id}) { parsedDateTime bottomLaneOutcome midLaneOutcome topLaneOutcome players(steamAccountId: ${owner}) { position lane role imp } } }`,
    );
    const mt = sum?.match;
    if (!mt) {
      out(`- ${s.label}: not returned`);
      continue;
    }
    const p = mt.players?.[0];
    out(`- ${s.label}: parsed ${mt.parsedDateTime ? "yes" : "no"}, lane outcomes ${[mt.bottomLaneOutcome, mt.midLaneOutcome, mt.topLaneOutcome].filter(Boolean).length}/3, position ${shape(p?.position)}, lane ${shape(p?.lane)}, role ${shape(p?.role)}, imp ${shape(p?.imp)}`);
    for (const part of ["stats", "events", "inventory"] as const) {
      const r = await gql<{ match: { players: Array<Record<string, unknown>> } | null }>(matchMeQuery(id, owner, part));
      const me = r?.match?.players?.[0];
      if (!me) {
        out(`  - ${part}: not returned`);
        continue;
      }
      const inner = (me.stats ?? me.playbackData) as Record<string, unknown> | null | undefined;
      const keys = inner ? Object.entries(inner).map(([k, v]) => `${k} ${shape(v)}`).join(" · ") : "empty";
      out(`  - ${part}: ${keys}`);
    }
  }
  out();
  out(`calls: STRATZ ${stratzCalls}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}

main().catch((e) => {
  console.log(`probe failed: ${String(e).replace(/\d{6,}/g, "#").slice(0, 300)}`);
  process.exit(1);
});
