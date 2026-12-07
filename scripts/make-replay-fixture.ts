// =============================================================================
//  The replay fixture (test/fixtures/replay/): one real match from the `dev-sample`
//  branch, cut to the event types our adapters read and anonymised, so the replay
//  adapter (src/replay-match.ts) and the timeline (src/replay.ts) are tested on a real
//  parse, not only on synthetic lines (audit 2026-11-09, C8).
//
//    git fetch origin dev-sample && mkdir /tmp/ds && for f in parsed.ndjson.gz extract.ndjson.gz opendota.json; do git show FETCH_HEAD:$f > /tmp/ds/$f; done
//    npx tsx scripts/make-replay-fixture.ts --from /tmp/ds
//
//  Anonymised: player names -> p0..p9, Steam ids -> 76561197960266728 + slot,
//  account ids -> 1000 + slot, match id -> 1, no start time, chat, teams or league.
// =============================================================================

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const KEEP = new Set([
  "interval", "epilogue",
  "DOTA_COMBATLOG_DAMAGE", "DOTA_COMBATLOG_DEATH", "DOTA_COMBATLOG_MODIFIER_ADD", "DOTA_COMBATLOG_MODIFIER_REMOVE",
  "DOTA_COMBATLOG_PURCHASE", "DOTA_COMBATLOG_ITEM", "DOTA_COMBATLOG_ABILITY", "DOTA_COMBATLOG_BUYBACK", "DOTA_ABILITY_LEVEL",
  "CHAT_MESSAGE_RUNE_PICKUP", "CHAT_MESSAGE_RUNE_BOTTLE", "obs", "sen", "obs_left", "sen_left",
]);
const OUT = "test/fixtures/replay";
const bytes = (s: string) => [...Buffer.from(s)].join(",");

function main(): void {
  const i = process.argv.indexOf("--from");
  const from = i > 0 ? process.argv[i + 1]! : "/tmp/ds";
  mkdirSync(OUT, { recursive: true });

  // parser lines: kept types only; the epilogue loses names, Steam ids, match id, teams
  const lines = gunzipSync(readFileSync(join(from, "parsed.ndjson.gz"))).toString("utf8").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    const e = JSON.parse(line) as { type?: string; key?: string };
    if (!e.type || !KEEP.has(e.type)) continue;
    if (e.type === "epilogue" && e.key) {
      let name = 0;
      let steam = 0;
      e.key = e.key
        .replace(/"playerName_":\{"bytes":\[[-\d,\s]*\]/g, () => `"playerName_":{"bytes":[${bytes(`p${name++}`)}]`)
        .replace(/"steamid_":\d+/g, () => `"steamid_":${(76561197960266728n + BigInt(steam++)).toString()}`)
        .replace(/"matchId_":\d+/, `"matchId_":1`)
        .replace(/"(radiantTeamTag_|direTeamTag_)":\{"bytes":\[[-\d,\s]*\]/g, (_m, f: string) => `"${f}":{"bytes":[]`)
        .replace(/"(radiantTeamId_|direTeamId_|leagueid_)":\d+/g, (_m, f: string) => `"${f}":0`);
      kept.push(JSON.stringify(e));
    } else kept.push(line);
  }
  writeFileSync(join(OUT, "parsed.ndjson.gz"), gzipSync(kept.join("\n") + "\n", { level: 9 }));

  // our extractor's lines carry no names: copied as they are
  writeFileSync(join(OUT, "extract.ndjson.gz"), readFileSync(join(from, "extract.ndjson.gz")));

  // OpenDota: only the fields OdMatch reads
  const od = JSON.parse(readFileSync(join(from, "opendota.json"), "utf8")) as {
    duration?: number; game_mode?: number; lobby_type?: number; radiant_win?: boolean;
    players?: Array<{ player_slot: number; rank_tier?: number | null; position_est?: number | null; lane_role?: number | null; is_roaming?: boolean | null }>;
  };
  const slim = {
    match_id: 1,
    duration: od.duration,
    game_mode: od.game_mode,
    lobby_type: od.lobby_type,
    radiant_win: od.radiant_win,
    players: (od.players ?? []).map((p, idx) => ({
      player_slot: p.player_slot,
      account_id: 1000 + idx,
      personaname: `p${idx}`,
      rank_tier: p.rank_tier ?? null,
      position_est: p.position_est ?? null,
      lane_role: p.lane_role ?? null,
      is_roaming: p.is_roaming ?? null,
    })),
  };
  writeFileSync(join(OUT, "opendota.json"), JSON.stringify(slim, null, 1) + "\n");
  console.log(`fixture: ${kept.length} of ${lines.length} lines kept`);
}

main();
