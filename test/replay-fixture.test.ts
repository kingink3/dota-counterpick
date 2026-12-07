// The replay adapter on a real parse (audit 2026-11-09 C8): test/fixtures/replay is one
// anonymised match from the dev-sample branch (scripts/make-replay-fixture.ts). The
// adapter's output is pinned in expected.json; after an intended change to the adapter:
//   UPDATE_REPLAY=1 npx tsx --test test/replay-fixture.test.ts   (the diff shows in the commit)
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { loadKB } from "../src/kb.js";
import type { ItemStats } from "../src/item-plan.js";
import { buildTimeline } from "../src/replay.js";
import { matchFromReplay, type OdMatch } from "../src/replay-match.js";
import { reviewMatch, type Benchmarks, type Ids } from "../src/review.js";

const DIR = "test/fixtures/replay";
const ids = JSON.parse(readFileSync("data/ids.json", "utf8")) as Ids;
const stats = JSON.parse(readFileSync("data/item-stats.json", "utf8")) as ItemStats;
const bench = JSON.parse(readFileSync("data/benchmarks.json", "utf8")) as Benchmarks;
const gz = (f: string) => gunzipSync(readFileSync(`${DIR}/${f}`)).toString("utf8").split("\n");
const lines = gz("parsed.ndjson.gz");
const extract = gz("extract.ndjson.gz");
const od = JSON.parse(readFileSync(`${DIR}/opendota.json`, "utf8")) as OdMatch;
const components = Object.fromEntries(Object.entries(stats.items).map(([k, v]) => [k, v.components]));
const costs = Object.fromEntries(Object.entries(stats.items).map(([k, v]) => [k, v.cost]));

const m = matchFromReplay(lines, od, { ids, components, costs, extract })!;
const replay = buildTimeline(lines)!;

/** what the adapter decides, per player: no data snapshots (benchmarks, item stats) involved. */
function snapshot(): unknown {
  const s = m.summary;
  return {
    winner: s.didRadiantWin ? "radiant" : "dire",
    duration: s.durationSeconds,
    lanes: [s.bottomLaneOutcome, s.midLaneOutcome, s.topLaneOutcome],
    players: s.players.map((p) => {
      const acc = Object.keys(m.players).find((a) => m.players[a]!.playerSlot === p.playerSlot)!;
      const me = m.players[acc]!;
      const pb = me.playbackData!;
      const st = me.stats!;
      return {
        slot: p.playerSlot,
        hero: ids.heroes[String(p.heroId)],
        position: p.position,
        lane: p.lane,
        kda: [p.kills, p.deaths, p.assists],
        deaths: pb.deathEvents!.length,
        kills: pb.killEvents!.length,
        assists: pb.assistEvents!.length,
        purchases: pb.purchaseEvents!.length,
        itemUses: pb.itemUsedEvents!.length,
        runes: pb.runeEvents!.length,
        buybacks: pb.buyBackEvents?.length ?? 0,
        learns: pb.abilityLearnEvents!.length,
        wards: st.wards!.length,
        dewards: st.wardDestruction!.length,
        stacks: st.campStack!.at(-1) ?? 0,
        lhAt10: st.lastHitsPerMinute!.slice(0, 10).reduce((a, b) => a + b, 0),
        nwAt10: st.networthPerMinute![10],
        deathsWithVision: pb.deathEvents!.filter((d) => (d as { vision?: { enemySawFor: number } }).vision).length,
      };
    }),
    health: m.health ? m.health.players.length : 0,
  };
}

test("replay fixture: the adapter's output on a real match is unchanged", () => {
  const got = JSON.parse(JSON.stringify(snapshot())) as unknown;
  const file = `${DIR}/expected.json`;
  if (process.env.UPDATE_REPLAY || !existsSync(file)) writeFileSync(file, JSON.stringify(got, null, 1) + "\n");
  assert.deepEqual(got, JSON.parse(readFileSync(file, "utf8")));
});

test("replay fixture: invariants of a real match", () => {
  const s = m.summary;
  assert.equal(Object.keys(m.players).length, 10, "ten accounts from the epilogue");
  for (const side of [true, false]) {
    const pos = s.players.filter((p) => p.isRadiant === side).map((p) => p.position).sort();
    assert.deepEqual(pos, ["POSITION_1", "POSITION_2", "POSITION_3", "POSITION_4", "POSITION_5"], "each side: positions 1-5 once");
  }
  for (const p of s.players) {
    const me = Object.values(m.players).find((x) => x.playerSlot === p.playerSlot)!;
    assert.equal(me.playbackData!.deathEvents!.length, p.deaths, `slot ${p.playerSlot}: death events = scoreboard deaths`);
  }
  const killsR = s.players.filter((p) => p.isRadiant).reduce((a, p) => a + (p.kills ?? 0), 0);
  const deathsD = s.players.filter((p) => !p.isRadiant).reduce((a, p) => a + (p.deaths ?? 0), 0);
  assert.ok(Math.abs(killsR - deathsD) <= 3, "radiant kills ~ dire deaths (denies, creeps and towers aside)");
  assert.ok(m.health && m.health.players.length === 10, "HP from our extractor for all ten");
});

test("replay fixture: every player's review runs and every finding is well formed", () => {
  const ctx = { kb: loadKB(), ids, stats, bench, label: (c: string) => c };
  for (const acc of Object.keys(m.players)) {
    const r = reviewMatch({ summary: m.summary, me: m.players[acc]!, positions: m.positions, vision: m.vision, ...(m.health ? { health: m.health } : {}), replay, source: "replay" }, Number(acc), ctx);
    for (const f of r.findings) {
      assert.equal(typeof f.id, "string");
      assert.ok(f.id.length > 0);
    }
  }
});
