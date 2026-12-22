// =============================================================================
//  Resolver - the rule engine core (ADR-012 §1-§4).
//
//  For each candidate subject (hero OR item) it produces a scored Recommendation
//  whose every point of score is backed by a Reason carrying a mechanism string:
//
//    edge basis      subject.tool[T] × edge(T→R).weight × enemy.reliance[R]
//                    guarded by conditions (BKB-guards, traps, census min_targets)
//    hero_edge basis hero_edge.weight                      (point enrichment)
//
//  Nothing scores without an explanation - that asymmetry IS the product (ADR-012 §4).
// =============================================================================

import { P } from "./params.js";
import { buildCensus, type Census } from "./census.js";
import { evaluateConditions } from "./conditions.js";
import { PHASE_MINUTES, POSITION_DAMAGE_RATE, TOOL_SCHOOL, type KnowledgeBase } from "./knowledge.js";
import { ARCHETYPES } from "./types.js";
import type {
  Archetype,
  AttackType,
  DamagePhase,
  DamagePhaseId,
  DamageRead,
  DealtSchool,
  DamageSchool,
  DraftState,
  EngineResult,
  HeroTags,
  Reason,
  Recommendation,
  TeamRead,
} from "./types.js";

interface Subject {
  kind: "hero" | "item";
  code: string;
  label: string;
  pos?: number[];
  /** tool code -> weight. */
  toolTable: Record<string, number>;
  /** heroes only (ADR-020): what the candidate endures / what it depends on. */
  resist?: Record<string, number>;
  tags?: HeroTags;
}

export interface ResolveOptions {
  /** hero picks: keep every candidate with evidence, also those at or below their own
   *  usual against this draft (edge <= 0) - for "why not X" and for inspecting the KB. */
  all?: boolean;
}

export function resolve(kb: KnowledgeBase, draft: DraftState, opts: ResolveOptions = {}): EngineResult {
  const census = buildCensus(kb, draft.enemyHeroes, draft.enemyItems);
  const allies = new Set(draft.allyHeroes ?? []);
  const synergy = buildSynergyIndex(kb, allies);

  const team = readTeam(kb, draft);
  const heroLocked = Boolean(draft.myHero);
  const heroes = heroLocked
    ? []
    : rankHeroes(heroCandidates(kb, draft, census, allies), kb, census, synergy, team, opts.all === true);
  // item builds tailored to the hero you play: a counter item that does not belong in
  // that hero's build (Eul's on a carry Sniper) sinks instead of topping the list.
  const fit = itemFitFor(kb, draft);
  const items = rankItems(kb, census, fit, team.enemyPos);
  const enemyDealt = damageProfile(kb, census.enemies, team.enemyPos);
  const defense = resolveDefense(kb, census, fit, enemyDealt);
  const damage = readDamage(census, enemyDealt);

  // Honest gap reporting (ADR-004): which enemies did nothing answer - offensively
  // OR defensively? (a pure threat we can itemise against is not a blind spot.)
  const answered = new Set<string>();
  for (const rec of [...heroes, ...items, ...defense]) {
    for (const e of rec.coverage) answered.add(e);
  }
  // an enemy (tagged OR untagged) is a gap only if nothing - including the wiki
  // layer - answered it.
  const uncovered = census.allSelected.filter((e) => !answered.has(e));

  return {
    heroes,
    items,
    defense,
    combos: kb.combos,
    damage,
    ...(team.read ? { team: team.read } : {}),
    uncovered,
    input: draft,
  };
}

// ---------------------------------------------------------------------------
//  Composition (ADR-023): what YOUR lineup still lacks, and who you face in lane
// ---------------------------------------------------------------------------

// P.TEAM_FULL_AT, P.DAMAGE_MIX_WEIGHT, P.DAMAGE_MIX_MIN_SHARE, LANE_WEIGHT: src/params.ts (ADR-039)

interface TeamContext {
  read?: TeamRead;
  /** need code -> { have, want, weight, tools } for gap bonuses. */
  gaps: Array<{ code: string; label: string; have: number; want: number; weight: number; tools: Record<string, number> }>;
  scale: number;
  /** shares of the allies' damage over the game (ADR-059). */
  physical: number;
  magic: number;
  pure: number;
  allies: number;
  lane: Set<string>;
  /** each enemy's assumed position (assignPositions). */
  enemyPos: Map<string, number>;
  myRole?: number;
  /** the allies already picked (incl. myHero). */
  allyCodes: string[];
}

function readTeam(kb: KnowledgeBase, draft: DraftState): TeamContext {
  const tagsOf = (c: string) => kb.taxonomy.hero_tags[c];
  const allyCodes = [...new Set([...(draft.allyHeroes ?? []), ...(draft.myHero ? [draft.myHero] : [])])].filter((c) => tagsOf(c));
  const gaps: TeamContext["gaps"] = [];
  const needsRead: TeamRead["needs"] = [];
  for (const n of kb.taxonomy.team_needs ?? []) {
    let have = 0;
    for (const a of allyCodes) have += capability(tagsOf(a)!.tool ?? {}, n.tools);
    have = round(have);
    needsRead.push({ code: n.code, label: n.label, have, want: n.want });
    gaps.push({ code: n.code, label: n.label, have, want: n.want, weight: n.weight, tools: n.tools });
  }
  const allyPos = assignPositions(kb, allyCodes, draft.myHero && draft.myRole !== undefined ? { hero: draft.myHero, pos: draft.myRole } : undefined);
  const dealt = damageProfile(kb, allyCodes, allyPos).whole;
  const { physical, magic, pure } = dealt;
  const enemyPos = assignPositions(kb, draft.enemyHeroes);
  const lane = laneOpponents(draft, enemyPos);
  const read: TeamRead | undefined =
    allyCodes.length || lane.size
      ? {
          needs: allyCodes.length ? needsRead : [],
          physical: round(physical),
          magic: round(magic),
          pure: round(pure),
          ...(lane.size ? { laneOpponents: [...lane] } : {}),
        }
      : undefined;
  return {
    ...(read ? { read } : {}),
    gaps,
    scale: Math.min(1, allyCodes.length / P.TEAM_FULL_AT),
    physical,
    magic,
    pure,
    allies: allyCodes.length,
    lane,
    enemyPos,
    ...(draft.myRole !== undefined ? { myRole: draft.myRole } : {}),
    allyCodes,
  };
}

function capability(tools: Record<string, number>, factors: Record<string, number>): number {
  let c = 0;
  for (const [t, f] of Object.entries(factors)) c += (tools[t] ?? 0) * f;
  return c;
}

/** A distinct position for each hero of one team: the cheapest assignment by how often
 *  each hero is played on each position (data/benchmarks.json); without the data, by the
 *  KB position lists (index 0 = main role; a position the hero does not play costs 4).
 *  `fixed` pins a known one (the hero you play on your role). */
export function assignPositions(kb: KnowledgeBase, heroes: string[], fixed?: { hero: string; pos: number }): Map<string, number> {
  const out = new Map<string, number>();
  const list = [...new Set(heroes)].filter((e) => kb.taxonomy.hero_tags[e]).slice(0, 5);
  if (!list.length) return out;
  const cost = (e: string, p: number) => {
    if (fixed && fixed.hero === e) return p === fixed.pos ? 0 : 100;
    // where the hero is actually played in our bracket (ADR-062): 0 for its most played
    // position, rising to 4 for one it is never played on
    const shares = kb.posShare?.[e];
    if (shares) return (1 - (shares[String(p)] ?? 0) / Math.max(...Object.values(shares), 1e-9)) * 4;
    const i = kb.taxonomy.hero_tags[e]!.pos.indexOf(p);
    return i < 0 ? 4 : i;
  };
  let best: { cost: number; pos: number[] } | undefined;
  const walk = (i: number, used: number[], acc: number) => {
    if (best && acc >= best.cost) return;
    if (i === list.length) {
      best = { cost: acc, pos: [...used] };
      return;
    }
    for (let p = 1; p <= 5; p++) {
      if (used.includes(p)) continue;
      used.push(p);
      walk(i + 1, used, acc + cost(list[i]!, p));
      used.pop();
    }
  };
  walk(0, [], 0);
  list.forEach((e, i) => out.set(e, best!.pos[i]!));
  return out;
}

/** Enemies you face in lane: by their assigned positions, your role picks the opposing lane. */
const LANE_OPPOSITION: Record<number, number[]> = { 1: [3, 4], 5: [3, 4], 2: [2], 3: [1, 5], 4: [1, 5] };
function laneOpponents(draft: DraftState, enemyPos: Map<string, number>): Set<string> {
  const out = new Set<string>();
  if (draft.myRole === undefined) return out;
  const opp = LANE_OPPOSITION[draft.myRole] ?? [];
  for (const [e, p] of enemyPos) if (opp.includes(p)) out.add(e);
  return out;
}

/** gap + damage-mix bonuses for one hero candidate (basis "team"). */
function teamReasons(kb: KnowledgeBase, team: TeamContext, code: string, tags: HeroTags | undefined): Reason[] {
  if (!tags || team.allies === 0) return [];
  const out: Reason[] = [];
  for (const g of team.gaps) {
    const missing = g.want - g.have;
    if (missing <= 0) continue;
    const c = capability(tags.tool ?? {}, g.tools);
    if (c <= 0) continue;
    const deficit = missing / g.want;
    const fill = Math.min(1, c / missing);
    out.push({
      enemy: g.code,
      basis: "team",
      need: g.code,
      mechanism: `your team has ${round(g.have)}/${g.want} ${g.label.toLowerCase()} - this pick adds ${round(c)}`,
      contribution: g.weight * team.scale * deficit * fill,
      factors: { edgeWeight: g.weight, toolWeight: round(c) },
    });
  }
  // damage mix: a lineup dealing (almost) one school is easy to itemise against
  // (pure counts toward neither: no single item answers it)
  const total = team.physical + team.magic + team.pure;
  if (team.allies >= 2 && total > 0) {
    const split = splitOf(kb, code);
    for (const school of ["magic", "physical"] as const) {
      const share = (school === "magic" ? team.magic : team.physical) / total;
      if (share >= P.DAMAGE_MIX_MIN_SHARE) continue;
      // a core dealing ~60% of the missing school fills the gap fully; pure counts too
      // (what answers the team's school does not answer it). Scaled by how much damage
      // the pick deals at all: a position 5 does not fix a lineup's damage mix.
      const rate = rateOf(kb, code, team.myRole);
      const volume = Math.min(1, rate.reduce((a, r, i) => a + r * PHASE_MINUTES[i]!, 0) / CORE_GAME_DAMAGE);
      const c = (((school === "magic" ? split[1] : split[0]) + split[2]) / 0.6) * volume;
      if (c < 0.5) continue;
      const other = school === "magic" ? "physical" : "magic";
      out.push({
        enemy: "damage_mix",
        basis: "team",
        need: "damage_mix",
        mechanism: `your team deals ${Math.round((1 - share) * 100)}% ${other} damage - one armor or magic-resistance item answers all of it; this pick adds ${school}`,
        contribution: P.DAMAGE_MIX_WEIGHT * team.scale * ((P.DAMAGE_MIX_MIN_SHARE - share) / P.DAMAGE_MIX_MIN_SHARE) * Math.min(1, c),
        factors: { edgeWeight: P.DAMAGE_MIX_WEIGHT, toolWeight: round(c) },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
//  Candidate pools
// ---------------------------------------------------------------------------

/** synergy index: candidate code -> ally partners it combos with (+ mechanism). */
type SynergyIndex = Map<string, Array<{ partner: string; mechanism: string }>>;

function buildSynergyIndex(kb: KnowledgeBase, allies: Set<string>): SynergyIndex {
  const index: SynergyIndex = new Map();
  if (allies.size === 0) return index;
  for (const c of kb.combos) {
    const [a, b] = c.pair;
    let cand: string | undefined;
    let partner: string | undefined;
    if (allies.has(a) && !allies.has(b)) [cand, partner] = [b, a];
    else if (allies.has(b) && !allies.has(a)) [cand, partner] = [a, b];
    else continue;
    const arr = index.get(cand) ?? [];
    if (!arr.some((x) => x.partner === partner)) arr.push({ partner, mechanism: c.mechanism });
    index.set(cand, arr);
  }
  return index;
}

function heroCandidates(
  kb: KnowledgeBase,
  draft: DraftState,
  census: Census,
  allies: Set<string>,
): Subject[] {
  const enemySet = new Set(census.enemies);
  const banned = new Set(draft.bannedHeroes ?? []);
  const subjects: Subject[] = [];
  for (const [code, tags] of Object.entries(kb.taxonomy.hero_tags)) {
    if (enemySet.has(code)) continue; // can't pick an enemy
    if (allies.has(code)) continue; // already on your team
    if (banned.has(code)) continue;
    if (draft.myHero && code === draft.myHero) continue;
    const positions = positionsOf(kb, code);
    if (draft.myRole !== undefined && !positions.includes(draft.myRole)) continue;
    // ADR-060: the KB lists the position, but in our bracket the hero is practically never
    // played there - not a pick to offer for it
    if (draft.myRole !== undefined && (kb.posShare?.[code]?.[String(draft.myRole)] ?? (kb.posShare?.[code] ? 0 : 1)) < P.ROLE_MIN_SHARE) continue;
    subjects.push({
      kind: "hero",
      code,
      label: prettifyHero(code),
      pos: positions,
      toolTable: tags.tool ?? {},
      resist: tags.resist ?? {},
      tags,
    });
  }
  return subjects;
}

/** One hero's pick evaluation against a full draft, without the candidate filters and
 *  without items / defence (ADR-063 backtest: every hero of a real lineup, on the position
 *  it was played). undefined when nothing speaks for or against it. */
export function heroEdge(kb: KnowledgeBase, draft: DraftState, hero: string): Recommendation | undefined {
  const tags = kb.taxonomy.hero_tags[hero];
  if (!tags) return undefined;
  const census = buildCensus(kb, draft.enemyHeroes, undefined);
  const allies = new Set(draft.allyHeroes ?? []);
  const synergy = buildSynergyIndex(kb, allies);
  const team = readTeam(kb, draft);
  const subject: Subject = { kind: "hero", code: hero, label: prettifyHero(hero), pos: positionsOf(kb, hero), toolTable: tags.tool ?? {}, resist: tags.resist ?? {}, tags };
  return rankHeroes([subject], kb, census, synergy, team, true)[0];
}

function itemCandidates(kb: KnowledgeBase): Subject[] {
  return kb.items.map((item) => ({
    kind: "item" as const,
    code: item.code,
    label: item.label,
    toolTable: item.tool,
  }));
}

/** How well an item suits the hero you play (data/item_fit.yaml, ADR-018). */
interface ItemFit {
  mult(code: string): number;
  info?: { archetype: Archetype; attack?: AttackType };
  /** tools the hero you play already has (Drow's Gust = silence): an item for the same tool is worth less. */
  self?: Record<string, number>;
  /** resistances the hero already has (Juggernaut's Blade Fury = debuff immunity): an item granting the same is worth less. */
  selfResist?: Record<string, number>;
}

/** what a defensive item grants, as a taxonomy resistance (for the "you already have it" check). */
const GRANTS: Record<string, string> = {
  black_king_bar: "self_debuff_immunity",
  linkens_sphere: "spell_block",
  crimson_guard: "physical_damage_block",
  vanguard: "physical_damage_block",
  butterfly: "evades_attacks",
  aeon_disk: "cheat_death",
  manta_style: "self_dispel",
};

// SELF_TOOL, SELF_TOOL_FLOOR, MID_CARRY_ATTACK: src/params.ts (ADR-039)

/** Archetype of the hero you play: your selected position wins, else the hero's
 *  first listed position (2 splits into right-click mid vs caster), with curated
 *  overrides for the heroes the heuristic gets wrong. */
export function archetypeOf(kb: KnowledgeBase, myHero?: string, myRole?: number): Archetype | undefined {
  const tags = myHero ? kb.taxonomy.hero_tags[myHero] : undefined;
  const override = myHero ? kb.itemFit?.override[myHero] : undefined;
  const pos = myRole ?? tags?.pos[0];
  if (pos === 4 || pos === 5) return "support";
  if (override) return override;
  if (pos === 1) return "carry";
  if (pos === 3) return "offlane";
  if (pos === 2) {
    if (!tags) return undefined; // a mid we know nothing about: don't guess
    return (tags.reliance.attack_reliant ?? 0) >= P.MID_CARRY_ATTACK ? "carry" : "caster";
  }
  return undefined;
}

function itemFitFor(kb: KnowledgeBase, draft: DraftState): ItemFit {
  const table = kb.itemFit;
  const archetype = archetypeOf(kb, draft.myHero, draft.myRole);
  const self = draft.myHero ? kb.taxonomy.hero_tags[draft.myHero]?.tool : undefined;
  const selfResist = draft.myHero ? kb.taxonomy.hero_tags[draft.myHero]?.resist : undefined;
  const own = { ...(self ? { self } : {}), ...(selfResist ? { selfResist } : {}) };
  if (!table || !archetype) return { mult: () => 1, ...own };
  const attack = draft.myHero ? kb.heroAttack?.[draft.myHero] : undefined;
  const col = ARCHETYPES.indexOf(archetype);
  const meleeOnly = new Set(table.meleeOnly);
  const rangedOnly = new Set(table.rangedOnly);
  return {
    info: { archetype, ...(attack ? { attack } : {}) },
    ...own,
    mult: (code) => {
      let m = table.fit[code]?.[col] ?? 1;
      if (attack === "ranged" && meleeOnly.has(code)) m = Math.min(m, table.wrongAttack);
      if (attack === "melee" && rangedOnly.has(code)) m = Math.min(m, table.wrongAttack);
      return m;
    },
  };
}

/** finalize an item rec with its fit multiplier applied (and recorded for the UI). */
function finalizeItem(code: string, label: string, reasons: Reason[], fit: ItemFit): Recommendation {
  const m = fit.mult(code);
  // a tool your hero already brings (Drow's Gust silences): the item adds little for it
  const own = (r: Reason) => (r.tool && r.contribution > 0 ? fit.self?.[r.tool] ?? 0 : 0);
  // an item granting what your hero already has (BKB on Juggernaut: Blade Fury) helps less
  const granted = GRANTS[code] ? fit.selfResist?.[GRANTS[code]!] ?? 0 : 0;
  const deduped = reasons.map((r) => {
    const w = Math.max(own(r), r.contribution > 0 ? granted : 0);
    return w >= P.SELF_TOOL ? { ...r, contribution: r.contribution * Math.max(P.SELF_TOOL_FLOOR, 1 - w), selfHas: true, ...(granted >= P.SELF_TOOL ? { selfGrant: GRANTS[code] } : {}) } : r;
  });
  const rec = finalizeRec("item", code, label, undefined, scaleReasons(deduped, m));
  if (fit.info) rec.fit = { ...fit.info, mult: m };
  return rec;
}

function scaleReasons(reasons: Reason[], m: number): Reason[] {
  return m === 1 ? reasons : reasons.map((r) => ({ ...r, contribution: r.contribution * m }));
}

// ---------------------------------------------------------------------------
//  What a team deals (ADR-059): school shares per hero (data/hero_damage.yaml) x
//  hero damage per minute by position and phase (data/benchmarks.json).
// ---------------------------------------------------------------------------

const PHASE_IDS: DamagePhaseId[] = ["lane", "mid", "late"];
const SCHOOLS: DealtSchool[] = ["physical", "magic", "pure"];

/** [physical, magic, pure] shares of a hero's damage. Without the data file: a guess
 *  from the tags (attack / spell reliance and the burst tools), as before ADR-059. */
function splitOf(kb: KnowledgeBase, hero: string): [number, number, number] {
  const d = kb.heroDamage?.[hero];
  if (d) return d;
  const tags = kb.taxonomy.hero_tags[hero];
  const phys = (tags?.reliance?.attack_reliant ?? 0) + (tags?.tool?.physical_burst ?? 0);
  const magic = (tags?.reliance?.spell_reliant ?? 0) + (tags?.tool?.magic_burst ?? 0);
  return phys + magic > 0 ? [phys / (phys + magic), magic / (phys + magic), 0] : [0.5, 0.5, 0];
}

/** hero damage per minute in [lane, mid, late] on a position; the position's mean when
 *  this hero has no sample there. */
function rateOf(kb: KnowledgeBase, hero: string, pos: number | undefined): [number, number, number] {
  const p = pos ?? kb.taxonomy.hero_tags[hero]?.pos[0] ?? 3;
  return kb.damageRate?.[hero]?.[String(p)] ?? POSITION_DAMAGE_RATE[p] ?? POSITION_DAMAGE_RATE[3]!;
}

interface Dealt {
  phases: DamagePhase[];
  /** shares over a 40-minute game. */
  whole: { physical: number; magic: number; pure: number };
  /** hero -> its damage over the game by school, in units of one average hero of this
   *  team (the team sums to its hero count). The scale of the school threats. */
  perHero: Map<string, { physical: number; magic: number; pure: number }>;
}

export function damageProfile(kb: KnowledgeBase, heroes: string[], pos: Map<string, number>): Dealt {
  const list = heroes.map((hero) => ({ hero, split: splitOf(kb, hero), rate: rateOf(kb, hero, pos.get(hero)) }));
  const phases: DamagePhase[] = PHASE_IDS.map((id, i) => {
    const total = list.reduce((s, h) => s + h.rate[i]!, 0) || 1;
    const share = (k: number) => list.reduce((s, h) => s + h.rate[i]! * h.split[k]!, 0) / total;
    return {
      id,
      physical: round(share(0)),
      magic: round(share(1)),
      pure: round(share(2)),
      by: list
        .map((h) => ({ hero: h.hero, share: round(h.rate[i]! / total), school: SCHOOLS[h.split.indexOf(Math.max(...h.split))]! }))
        .sort((a, b) => b.share - a.share),
    };
  });
  const game = (h: (typeof list)[number]) => h.rate.reduce((s, r, i) => s + r * PHASE_MINUTES[i]!, 0);
  const total = list.reduce((s, h) => s + game(h), 0) || 1;
  const perHero: Dealt["perHero"] = new Map();
  const whole = { physical: 0, magic: 0, pure: 0 };
  for (const h of list) {
    const part = game(h) / total;
    whole.physical += part * h.split[0];
    whole.magic += part * h.split[1];
    whole.pure += part * h.split[2];
    const k = part * list.length;
    perHero.set(h.hero, { physical: k * h.split[0], magic: k * h.split[1], pure: k * h.split[2] });
  }
  return { phases, whole, perHero };
}

/** damage to heroes over 40 minutes of an average core (positions 1-3). */
const CORE_GAME_DAMAGE = [1, 2, 3].reduce((s, p) => s + POSITION_DAMAGE_RATE[p]!.reduce((a, r, i) => a + r * PHASE_MINUTES[i]!, 0), 0) / 3;

/** summed weight of the piercing tool in their lineup at which the discount is full
 *  (about two heroes built around a piercing disable). */
const PIERCE_FULL = 1.5;

/** a hero dealing less than this of a school (in average-hero units) is not a reason
 *  to buy against that school. */
const SCHOOL_THREAT_MIN = 0.25;

// ---------------------------------------------------------------------------
//  Defensive layer: enemy threat tools -> defensive items (mirror of edges)
// ---------------------------------------------------------------------------

function resolveDefense(
  kb: KnowledgeBase,
  census: Census,
  fit: ItemFit,
  dealt: Dealt,
): Recommendation[] {
  const byItem = new Map<string, { label: string; reasons: Reason[] }>();
  // ADR-060: counter items weigh a reason by the target (mean weight over five positions
  // = (1 + TARGET_FLOOR) / 2). The school threats sum to the number of enemies, so they
  // take the same factor: both lists are shown and planned together, on one scale.
  const schoolScale = (1 + P.TARGET_FLOOR) / 2;

  for (const d of kb.defenseEdges) {
    const targetedBy = d.targeted_only ? kb.toolByCode.get(d.threat!)?.targeted_by : undefined;
    // per-enemy threat magnitude: a specific tool, or the broad damage school.
    const threatOf = (enemy: string): number => {
      if (d.except?.includes(enemy) || (d.only && !d.only.includes(enemy))) return 0;
      if (d.school) {
        const x = dealt.perHero.get(enemy)?.[d.school] ?? 0;
        return x >= SCHOOL_THREAT_MIN ? round(x * schoolScale) : 0;
      }
      // ADR-075: a spell block does not meet an area disable (Call, Chrono). A tool that
      // comes from an item (Abyssal Blade) is a targeted cast.
      if (d.targeted_only && !targetedBy?.includes(enemy) && !census.viaOf(enemy, "tool", d.threat!)) return 0;
      return census.tagsOf(enemy)!.tool?.[d.threat!] ?? 0;
    };
    // census gate: how many enemies carry the threat / deal that school.
    if (d.min_threat !== undefined) {
      // a school: only enemies dealing a real part of it count as carriers
      const carriers = census.enemies.filter((e) => threatOf(e) >= (d.school ? 0.5 * schoolScale : Number.MIN_VALUE)).length;
      if (carriers < d.min_threat) continue;
    }
    const label = d.school ? `${d.school} damage` : d.threat;
    // the item is pierced by a tool their lineup has (BKB vs Doom / Chrono / Black Hole)
    const pierce = d.pierced_by ? census.enemies.reduce((s, e) => s + (census.tagsOf(e)!.tool?.[d.pierced_by!] ?? 0), 0) : 0;
    const kept = 1 - P.PIERCE_DISCOUNT * Math.min(1, pierce / PIERCE_FULL);
    for (const enemy of census.enemies) {
      const threatWeight = threatOf(enemy);
      if (threatWeight <= 0) continue;

      const entry = byItem.get(d.item) ?? { label: d.label, reasons: [] };
      entry.reasons.push({
        enemy,
        basis: "defense",
        tool: label,
        mechanism: d.mechanism,
        contribution: threatWeight * d.weight * kept,
        factors: { threatWeight, defenseWeight: d.weight },
        ...(kept < 1 ? { notes: [`their disables that pierce it: x${round(kept)}`] } : {}),
        ...viaField(d.threat ? census.viaOf(enemy, "tool", d.threat) : undefined),
      });
      byItem.set(d.item, entry);
    }
  }

  const recs = [...byItem.entries()].map(([code, { label, reasons }]) =>
    finalizeItem(code, label, reasons, fit),
  );
  return recs.sort(rankCompare);
}

// ---------------------------------------------------------------------------
//  Offensive item layer: tag-derived recs + item_edges enrichment
// ---------------------------------------------------------------------------

function rankItems(
  kb: KnowledgeBase,
  census: Census,
  fit: ItemFit,
  enemyPos: Map<string, number>,
): Recommendation[] {
  const acc = new Map<string, { label: string; reasons: Reason[] }>();

  // tag-based: items carrying tool tags, scored through the same edges
  for (const subject of itemCandidates(kb)) {
    const reasons = scoreSubject(subject, kb, census);
    if (reasons.length) acc.set(subject.code, { label: subject.label, reasons });
  }

  // item->hero point counters (e.g. Nullifier vs Necrophos, + wiki items) merged on top
  const selected = new Set(census.allSelected);
  for (const ie of kb.itemEdges) {
    if (!selected.has(ie.target)) continue;
    const entry = acc.get(ie.item) ?? { label: ie.label, reasons: [] };
    entry.reasons.push({
      enemy: ie.target,
      basis: "item_edge",
      mechanism: ie.mechanism.trim(),
      contribution: ie.weight,
      factors: { edgeWeight: ie.weight },
      ...(ie.source ? { source: ie.source } : {}),
    });
    acc.set(ie.item, entry);
  }

  // ADR-060: like hero picks, an item's reasons are weighted by the target and saturate per enemy
  for (const entry of acc.values()) focusReasons(entry.reasons, enemyPos);

  const recs = [...acc.entries()]
    .map(([code, { label, reasons }]) => finalizeItem(code, label, reasons, fit))
    .filter((r) => r.score > 0); // blunted into this lineup more than it answers (ADR-022)
  return recs.sort(rankCompare);
}

// ---------------------------------------------------------------------------
//  Scoring
// ---------------------------------------------------------------------------

// SYNERGY_WEIGHT: src/params.ts (ADR-039)

/** Attach the candidate's public-match win rate vs the selected enemies (stat layer,
 *  ADR-005) and its tilt on the rank (ADR-035).
 *
 *  The tilt measures the MATCHUP, not the meta: for each enemy the expected win rate
 *  comes from both heroes' base win rates (log-odds difference), and only the gap
 *  between the actual and the expected rate counts. A strong meta hero no longer
 *  rises just for winning 54% against everyone. Games-weighted; small samples barely
 *  move; KB mechanics still dominate (factor 0.94..1.06). The factor and the gap are
 *  kept on the recommendation (`stat`) so the score stays explainable. */
function attachWinrate(rec: Recommendation, kb: KnowledgeBase, census: Census): void {
  const mu = kb.matchups?.[rec.code];
  if (!mu) return;
  const base = baseWinrates(kb.matchups!);
  const own = base.get(rec.code);
  const breakdown: Array<{ enemy: string; wr: number; n: number; expected?: number }> = [];
  let weighted = 0;
  let games = 0;
  for (const enemy of census.allSelected) {
    const pair = mu[enemy];
    if (!pair) continue;
    const [wr, n] = pair;
    const theirs = base.get(enemy);
    const expected = own !== undefined && theirs !== undefined ? sigmoid(logit(own) - logit(theirs)) : undefined;
    breakdown.push({ enemy, wr, n, ...(expected !== undefined ? { expected: round3(expected) } : {}) });
    weighted += wr * n;
    games += n;
  }
  if (games === 0) return;
  const winrate = weighted / games;
  rec.winrate = round3(winrate);
  rec.winrateGames = games;
  rec.matchups = breakdown.sort((a, b) => a.wr - b.wr);
}



/** each hero's games-weighted win rate over all its recorded matchups (cached per table). */
const baseCache = new WeakMap<object, Map<string, number>>();
function baseWinrates(table: NonNullable<KnowledgeBase["matchups"]>): Map<string, number> {
  const hit = baseCache.get(table);
  if (hit) return hit;
  const out = new Map<string, number>();
  for (const [hero, row] of Object.entries(table)) {
    let w = 0;
    let n = 0;
    for (const [wr, g] of Object.values(row)) {
      w += wr * g;
      n += g;
    }
    if (n > 0) out.set(hero, w / n);
  }
  baseCache.set(table, out);
  return out;
}
const logit = (p: number) => Math.log(Math.min(0.99, Math.max(0.01, p)) / (1 - Math.min(0.99, Math.max(0.01, p))));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const round3 = (x: number) => Math.round(x * 1000) / 1000;

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** KB reasons for one hero candidate against the draft: counters, risks and resilience
 *  per enemy (lane weight, target weight and per-enemy saturation applied), then what the
 *  pick adds to the allied lineup. */
function heroReasons(subject: Subject, kb: KnowledgeBase, census: Census, synergy: SynergyIndex, team: TeamContext): Reason[] {
  const reasons: Reason[] = scoreSubject(subject, kb, census).map((r) =>
    team.lane.has(r.enemy)
      ? { ...r, contribution: r.contribution * P.LANE_WEIGHT, notes: [...(r.notes ?? []), "lane opponent"] }
      : r,
  );
  focusReasons(reasons, team.enemyPos);
  reasons.push(...teamReasons(kb, team, subject.code, subject.tags));
  for (const s of synergy.get(subject.code) ?? []) {
    reasons.push({
      enemy: s.partner,
      basis: "synergy",
      mechanism: s.mechanism.trim(),
      contribution: P.SYNERGY_WEIGHT,
      factors: { edgeWeight: P.SYNERGY_WEIGHT },
    });
  }
  return reasons;
}

const isTeamReason = (r: Reason) => r.basis === "synergy" || r.basis === "team";

/** KB reasons of every hero candidate against ONE enemy (no baseline, no statistics, no
 *  role fit): the input of the baselines (src/baseline.ts) and of the KB validation. */
export function kbPairReasons(kb: KnowledgeBase, enemy: string, myRole?: number): Map<string, Reason[]> {
  const draft: DraftState = { enemyHeroes: [enemy], ...(myRole !== undefined ? { myRole } : {}) };
  const census = buildCensus(kb, draft.enemyHeroes, undefined);
  const team = readTeam(kb, draft);
  const out = new Map<string, Reason[]>();
  for (const subject of heroCandidates(kb, draft, census, new Set())) {
    out.set(subject.code, heroReasons(subject, kb, census, new Map(), team).filter((r) => !isTeamReason(r)));
  }
  return out;
}
export function kbPairScores(kb: KnowledgeBase, enemy: string, myRole?: number): Map<string, number> {
  return new Map([...kbPairReasons(kb, enemy, myRole)].map(([hero, rs]) => [hero, rs.reduce((s, r) => s + r.contribution, 0)]));
}

/** Hero picks (ADR-061). The score is an estimated win-rate edge against this draft, in
 *  percentage points, built per enemy:
 *
 *    lift   = KB score against the enemy - the hero's baseline (what it scores against an
 *             average hero of that position; data/baselines.json). A hero with many tool
 *             tags scores high against everyone; only the part above its own usual is
 *             about THIS draft.
 *    prior  = KB_PP_PER_POINT x lift            (mechanics, in pp)
 *    gap    = measured win rate of the pair - the rate expected from both base rates
 *    edge   = (games x gap + STAT_PRIOR_GAMES x prior) / (games + STAT_PRIOR_GAMES)
 *
 *  i.e. the measured matchup shrunk toward the mechanics by sample size: with no games
 *  the KB decides, with thousands the data does. What the pick adds to the allied lineup
 *  (team gaps, combos) is KB-only, converted with the same KB_PP_PER_POINT. */
function rankHeroes(
  subjects: Subject[],
  kb: KnowledgeBase,
  census: Census,
  synergy: SynergyIndex,
  team: TeamContext,
  keepAll: boolean,
): Recommendation[] {
  const recs: Recommendation[] = [];
  const base = kb.matchups ? baseWinrates(kb.matchups) : undefined;
  const roleKey = String(team.myRole ?? 0);
  for (const subject of subjects) {
    const reasons = heroReasons(subject, kb, census, synergy, team);
    const baseline = kb.baselines?.[roleKey]?.[subject.code];
    const own = base?.get(subject.code);
    const byEnemy: NonNullable<Recommendation["edge"]>["byEnemy"] = [];
    let evidence = reasons.some((r) => r.contribution > 0);
    for (const enemy of census.enemies) {
      const kbScore = reasons.filter((r) => r.enemy === enemy && !isTeamReason(r)).reduce((s, r) => s + r.contribution, 0);
      const usual = baseline?.[(team.enemyPos.get(enemy) ?? 3) - 1] ?? 0;
      const prior = P.KB_PP_PER_POINT * (kbScore - usual);
      const pair = kb.matchups?.[subject.code]?.[enemy];
      const theirs = base?.get(enemy);
      let edge = prior;
      let gap: number | undefined;
      let games = 0;
      if (pair && own !== undefined && theirs !== undefined) {
        games = pair[1];
        gap = (pair[0] - sigmoid(logit(own) - logit(theirs))) * 100;
        // the same matchup as recorded from the enemy's side: the two do not sum to exactly
        // 100% (separate samples), their mean is the unbiased estimate
        const mirror = kb.matchups?.[enemy]?.[subject.code];
        if (mirror) {
          const back = -(mirror[0] - sigmoid(logit(theirs) - logit(own))) * 100;
          gap = (gap * pair[1] + back * mirror[1]) / (pair[1] + mirror[1]);
          games = Math.round((pair[1] + mirror[1]) / 2);
        }
        edge = (games * gap + P.STAT_PRIOR_GAMES * prior) / (games + P.STAT_PRIOR_GAMES);
        evidence = true;
      }
      byEnemy.push({
        enemy,
        kb: round(kbScore),
        baseline: round(usual),
        ...(gap !== undefined ? { gap: round(gap), games } : {}),
        dataWeight: round(games / (games + P.STAT_PRIOR_GAMES)),
        edge: round(edge),
      });
    }
    // a candidate needs something to stand on: a mechanism for it or a measured matchup
    if (!evidence) continue;
    const teamPart = P.TEAM_KB_SCALE * P.KB_PP_PER_POINT * reasons.filter(isTeamReason).reduce((s, r) => s + r.contribution, 0);
    // measured synergy with the allies already picked (ADR-063)
    const withAllies: NonNullable<NonNullable<Recommendation["edge"]>["allies"]> = [];
    if (kb.allyMatchups && own !== undefined) {
      for (const ally of team.allyCodes) {
        if (ally === subject.code) continue;
        const a = kb.allyMatchups[subject.code]?.[ally];
        const b = kb.allyMatchups[ally]?.[subject.code];
        const theirs = base?.get(ally);
        if ((!a && !b) || theirs === undefined) continue;
        const expected = sigmoid(logit(own) + logit(theirs));
        let w = 0;
        let s = 0;
        for (const x of [a, b]) if (x) { s += (x[0] - expected) * 100 * x[1]; w += x[1]; }
        const gapA = s / w;
        withAllies.push({ ally, gap: round(gapA), games: Math.round(w / ((a ? 1 : 0) + (b ? 1 : 0))), edge: round(P.SYN_DATA_WEIGHT * gapA) });
      }
    }
    const allyPart = withAllies.reduce((s, x) => s + x.edge, 0);
    const total = byEnemy.reduce((s, x) => s + x.edge, 0) + teamPart + allyPart;
    // not better than its own usual against this draft: not a counter-pick
    if (total <= 0 && !keepAll) continue;
    const rec = finalizeRec("hero", subject.code, subject.label, subject.pos, reasons);
    rec.edge = { total: round(total), team: round(teamPart), byEnemy, ...(withAllies.length ? { allies: withAllies } : {}) };
    rec.score = round(total);
    // "answers X": a mechanism against X, or a clearly winning measured matchup
    for (const x of byEnemy) {
      if (x.edge >= EDGE_COVERS && x.dataWeight >= 0.5 && !rec.coverage.includes(x.enemy)) rec.coverage.push(x.enemy);
    }
    if (team.myRole !== undefined) {
      const fit = roleFit(kb, subject.code, team.myRole);
      rec.roleFit = fit;
      if (rec.score > 0) rec.score = round(rec.score * fit.factor);
    }
    attachWinrate(rec, kb, census);
    recs.push(rec);
  }
  return recs.sort(rankCompare);
}

/** a measured matchup at least this good (pp, with the data weighing over half) counts as
 *  "answers this enemy" even without a KB mechanism. */
const EDGE_COVERS = 1;

/** The positions a hero is offered for and shown with: the KB list, plus any position it
 *  is played on in at least ROLE_DATA_SHARE of its games in our bracket (data/benchmarks.json),
 *  most played first. The KB list goes stale between reviews; the data does not. */
export function positionsOf(kb: KnowledgeBase, hero: string): number[] {
  const own = kb.taxonomy.hero_tags[hero]?.pos ?? [];
  const shares = kb.posShare?.[hero];
  if (!shares) return own;
  const extra = Object.entries(shares)
    .filter(([p, s]) => s >= P.ROLE_DATA_SHARE && !own.includes(Number(p)))
    .sort((a, b) => b[1] - a[1])
    .map(([p]) => Number(p));
  return extra.length ? [...own, ...extra] : own;
}

/** How usual a hero is on a position (ADR-060): its share of games there relative to its
 *  most played position (data/benchmarks.json); without the data, by the order of the
 *  KB position list (main 1, second 0.5, third 0.25). Factor: ROLE_FLOOR .. 1. */
export function roleFit(kb: KnowledgeBase, hero: string, pos: number): NonNullable<Recommendation["roleFit"]> {
  const shares = kb.posShare?.[hero];
  let rel: number;
  let share: number | undefined;
  if (shares) {
    share = shares[String(pos)] ?? 0;
    rel = Math.min(1, share / Math.max(...Object.values(shares), 1e-9));
  } else {
    const i = kb.taxonomy.hero_tags[hero]?.pos.indexOf(pos) ?? -1;
    rel = i < 0 ? 0 : Math.pow(0.5, i);
  }
  return { pos, ...(share !== undefined ? { share } : {}), rel: round(rel), factor: round(P.ROLE_FLOOR + (1 - P.ROLE_FLOOR) * rel) };
}

// P.TARGET_FLOOR, P.STACK_DECAY: src/params.ts (ADR-059); counter items too since ADR-060

/** How much a counter reason against a hero on this position counts: 1 for their
 *  position 1, falling linearly to TARGET_FLOOR for their position 5. */
export function targetWeight(pos: number | undefined): number {
  if (pos === undefined) return 1;
  return 1 - ((Math.min(5, Math.max(1, pos)) - 1) / 4) * (1 - P.TARGET_FLOOR);
}

/** Hero picks (ADR-059) and counter items (ADR-060): what a pick does to the enemy is weighted by who the enemy is
 *  and saturates per enemy. In place, on the counter reasons (edge / hero_edge, > 0):
 *    - target weight: an answer to their carry outweighs the same answer to their
 *      position 5;
 *    - stacking: against one enemy the strongest reason counts in full, the next
 *      x STACK_DECAY, the third x STACK_DECAY^2 ... so one decisive counter is not
 *      outvoted by many generic ones against the same target.
 *  Risks, resistances, team and synergy reasons are untouched. */
function focusReasons(reasons: Reason[], enemyPos: Map<string, number>): void {
  const byEnemy = new Map<string, number[]>();
  reasons.forEach((r, i) => {
    if ((r.basis !== "edge" && r.basis !== "hero_edge" && r.basis !== "item_edge") || r.contribution <= 0) return;
    const w = targetWeight(enemyPos.get(r.enemy));
    if (w !== 1) reasons[i] = { ...r, contribution: r.contribution * w, factors: { ...r.factors, targetWeight: round(w) } };
    byEnemy.set(r.enemy, [...(byEnemy.get(r.enemy) ?? []), i]);
  });
  for (const idx of byEnemy.values()) {
    idx.sort((a, b) => reasons[b]!.contribution - reasons[a]!.contribution);
    idx.forEach((i, rank) => {
      if (rank === 0) return;
      const k = Math.pow(P.STACK_DECAY, rank);
      const r = reasons[i]!;
      reasons[i] = { ...r, contribution: r.contribution * k, factors: { ...r.factors, stackWeight: round(k) } };
    });
  }
}

/** Build a Recommendation from raw reasons: score, coverage, synergy, school, sorted reasons. */
function finalizeRec(
  kind: "hero" | "item",
  code: string,
  label: string,
  pos: number[] | undefined,
  reasons: Reason[],
): Recommendation {
  const score = reasons.reduce((s, r) => s + r.contribution, 0);
  const school = dominantSchool(reasons);
  const coverage = [
    ...new Set(
      reasons.filter((r) => r.basis !== "synergy" && r.basis !== "team" && r.contribution > 0).map((r) => r.enemy),
    ),
  ];
  const synergyWith = [...new Set(reasons.filter((r) => r.basis === "synergy").map((r) => r.enemy))];
  const risks = [...new Set(reasons.filter((r) => r.contribution < 0).map((r) => r.enemy))];
  return {
    kind,
    code,
    label,
    ...(pos ? { pos } : {}),
    score: round(score),
    coverage,
    ...(synergyWith.length ? { synergyWith } : {}),
    ...(risks.length ? { risks } : {}),
    ...(school ? { school } : {}),
    // counter/resist reasons first (by contribution), then synergy, then risks
    reasons: reasons
      .slice()
      .sort((a, b) => {
        const rank = (r: Reason) => (r.contribution < 0 ? 2 : r.basis === "synergy" || r.basis === "team" ? 1 : 0);
        const as = rank(a);
        const bs = rank(b);
        if (as !== bs) return as - bs;
        return b.contribution - a.contribution;
      })
      .map((r) => ({ ...r, contribution: round(r.contribution) })),
  };
}

/** Pick the candidate's damage school by summing contribution per tool school. */
function dominantSchool(reasons: Reason[]): DamageSchool | undefined {
  let phys = 0;
  let magic = 0;
  for (const r of reasons) {
    if (r.basis !== "edge") continue; // school = what the candidate DEALS
    const school = r.tool ? TOOL_SCHOOL[r.tool] : undefined;
    if (school === "physical") phys += r.contribution;
    else if (school === "magic") magic += r.contribution;
  }
  if (phys === 0 && magic === 0) return undefined;
  if (phys > magic * 1.25) return "physical";
  if (magic > phys * 1.25) return "magic";
  return undefined; // mixed / neutral -> no badge
}

// ---------------------------------------------------------------------------
//  Magic vs physical damage read of the enemy team
// ---------------------------------------------------------------------------

function readDamage(census: Census, dealt: Dealt): DamageRead {
  let physicalVuln = 0;
  let magicVuln = 0;
  for (const enemy of census.enemies) {
    const rel = census.tagsOf(enemy)!.reliance ?? {};
    // what to bring against them (defensive weakness): low_armor -> physical,
    // magic_burst_vulnerable / high_armor (physical mitigated) -> magic, and
    // squishy_to_burst dies to either.
    const anySquish = 0.5 * (rel.squishy_to_burst ?? 0);
    physicalVuln += (rel.low_armor ?? 0) + anySquish;
    magicVuln += (rel.magic_burst_vulnerable ?? 0) + (rel.high_armor ?? 0) + anySquish;
  }
  // what they deal (ADR-059): school shares x damage per minute, over the game and by phase
  const w = census.enemies.length ? dealt.whole : { physical: 0, magic: 0, pure: 0 };
  return {
    physicalVuln: round(physicalVuln),
    magicVuln: round(magicVuln),
    offenseLean: lean(physicalVuln, magicVuln),
    physThreat: round(w.physical),
    magicThreat: round(w.magic),
    pureThreat: round(w.pure),
    phases: census.enemies.length ? dealt.phases : [],
    defenseLean: lean(w.physical, w.magic),
  };
}

function lean(phys: number, magic: number): "physical" | "magic" | "mixed" {
  if (phys === 0 && magic === 0) return "mixed";
  if (phys > magic * 1.3) return "physical";
  if (magic > phys * 1.3) return "magic";
  return "mixed";
}

function scoreSubject(
  subject: Subject,
  kb: KnowledgeBase,
  census: Census,
): Reason[] {
  const reasons: Reason[] = [];
  const subjectHasTool = (toolCode: string) =>
    (subject.toolTable[toolCode] ?? 0) > 0;

  // --- edge basis: tag -> tag ---------------------------------------------
  for (const [toolCode, toolWeight] of Object.entries(subject.toolTable)) {
    if (toolWeight <= 0) continue;
    const edges = kb.edgesByTool.get(toolCode);
    if (!edges) continue;

    for (const edge of edges) {
      for (const enemy of census.enemies) {
        const enemyTags = census.tagsOf(enemy)!;
        const relianceWeight = enemyTags.reliance?.[edge.target] ?? 0;
        if (relianceWeight <= 0) continue;

        const guard = evaluateConditions(
          edge.conditions,
          enemyTags,
          subjectHasTool,
          census,
          edge.target,
        );
        if (!guard.ok) continue;

        const edgeWeight = subject.kind === "hero" ? (edge.pick_weight ?? edge.weight) : edge.weight;
        const contribution = toolWeight * edgeWeight * relianceWeight;
        reasons.push({
          enemy,
          basis: "edge",
          tool: toolCode,
          reliance: edge.target,
          mechanism: edge.mechanism,
          contribution,
          factors: {
            toolWeight,
            edgeWeight,
            relianceWeight,
          },
          ...(guard.notes.length ? { notes: guard.notes } : {}),
          ...viaField(census.viaOf(enemy, "reliance", edge.target)),
        });
      }
    }
  }

  // --- hero_edge basis: point enrichment on top of the basis --------------
  // Matches ALL selected enemies (incl. untagged), so wiki edges cover heroes
  // outside hero_tags. Conditions are only evaluable on tagged targets.
  if (subject.kind === "hero") {
    const selected = new Set(census.allSelected);
    for (const he of kb.heroEdges) {
      if (he.subject !== subject.code) continue;
      if (!selected.has(he.target)) continue;
      let notes: string[] = [];
      if (he.conditions) {
        const enemyTags = census.tagsOf(he.target);
        if (!enemyTags) continue; // can't evaluate conditions on an untagged target
        const guard = evaluateConditions(he.conditions, enemyTags, subjectHasTool, census, "");
        if (!guard.ok) continue;
        notes = guard.notes;
      }
      reasons.push({
        enemy: he.target,
        basis: "hero_edge",
        mechanism: he.mechanism.trim(),
        contribution: he.weight,
        factors: { edgeWeight: he.weight },
        ...(notes.length ? { notes } : {}),
        ...(he.source ? { source: he.source } : {}),
      });
    }
  }

  scoreTwoSided(subject, kb, census, reasons);
  return reasons;
}

// ---------------------------------------------------------------------------
//  Two-sided scoring (ADR-020; blunted-by-reliance ADR-022): a pick is also judged by what it ENDURES and by
//  what in the enemy lineup hits ITS weaknesses - not only by what it deals.
//
//    resist  (+) candidate resistance x enemy tool / damage source   (resist_edges)
//    risk    (-) enemy tool x candidate reliance                     (edges, reversed)
//    blunted (-) candidate tool OR reliance x enemy resistance       (resist_edges, reversed)
//
//  Offense stays the backbone: penalties are scaled down (a risk is a reason to
//  play carefully, not a hard veto) and capped per enemy so a long reliance list
//  doesn't bury a hero.
// ---------------------------------------------------------------------------

// P.RESIST_WEIGHT, P.RISK_WEIGHT, P.BLUNT_WEIGHT, P.RESIST_CAP, RISK_CAP: src/params.ts (ADR-039)

function scoreTwoSided(subject: Subject, kb: KnowledgeBase, census: Census, out: Reason[]): void {
  for (const enemy of census.enemies) {
    const enemyTags = census.tagsOf(enemy)!;
    const enemyTools = enemyTags.tool ?? {};
    const enemyRel = enemyTags.reliance ?? {};
    const resist: Reason[] = [];
    const risk: Reason[] = [];

    // resist: what the candidate endures (heroes only)
    for (const [code, rw] of Object.entries(subject.resist ?? {})) {
      if (rw <= 0) continue;
      // this enemy carries the answer to the resistance -> no credit vs them
      if ((kb.resistPiercedBy.get(code) ?? []).some((t) => (enemyTools[t] ?? 0) > 0)) continue;
      for (const re of kb.resistEdgesBy.get(code) ?? []) {
        const ew = re.tool ? (enemyTools[re.tool] ?? 0) : (enemyRel[re.reliance!] ?? 0);
        if (ew <= 0) continue;
        resist.push({
          enemy,
          basis: "resist",
          resistance: code,
          ...(re.tool ? { tool: re.tool } : { reliance: re.reliance }),
          mechanism: re.mechanism,
          contribution: P.RESIST_WEIGHT * rw * re.weight * ew,
          factors: { resistWeight: rw, edgeWeight: re.weight, enemyWeight: ew },
          ...viaField(re.tool ? census.viaOf(enemy, "tool", re.tool) : census.viaOf(enemy, "reliance", re.reliance!)),
        });
      }
    }

    // risk: the enemy's tools hit the candidate's reliances (heroes only)
    if (subject.tags) {
      const myRel = subject.tags.reliance ?? {};
      const enemyHasTool = (t: string) => (enemyTools[t] ?? 0) > 0;
      for (const [toolCode, tw] of Object.entries(enemyTools)) {
        if (tw <= 0) continue;
        for (const edge of kb.edgesByTool.get(toolCode) ?? []) {
          const cw = myRel[edge.target] ?? 0;
          if (cw <= 0) continue;
          if (edge.conditions?.min_targets !== undefined) continue; // team-level gate, not 1:1
          const guard = evaluateConditions(edge.conditions, subject.tags, enemyHasTool, census, edge.target);
          if (!guard.ok) continue;
          risk.push({
            enemy,
            basis: "risk",
            tool: toolCode,
            reliance: edge.target,
            mechanism: edge.mechanism,
            contribution: -P.RISK_WEIGHT * tw * (edge.pick_weight ?? edge.weight) * cw,
            factors: { toolWeight: tw, edgeWeight: edge.pick_weight ?? edge.weight, relianceWeight: cw },
            ...viaField(census.viaOf(enemy, "tool", toolCode)),
          });
        }
      }
    }

    // blunted: the candidate's tool is weak into this enemy's resistance (heroes + items)
    for (const [code, ew] of Object.entries(enemyTags.resist ?? {})) {
      if (ew <= 0) continue;
      // the candidate brings the answer (Nyx's mana burn vs Mana Shield) -> not blunted
      if ((kb.resistPiercedBy.get(code) ?? []).some((t) => (subject.toolTable[t] ?? 0) > 0)) continue;
      for (const [toolCode, tw] of Object.entries(subject.toolTable)) {
        if (tw <= 0) continue;
        // ADR-077: their Linken's does not meet a hero's area disable (Call, Overgrowth)
        const targetedBy = kb.toolByCode.get(toolCode)?.targeted_by;
        if (code === "spell_block" && subject.kind === "hero" && targetedBy && !targetedBy.includes(subject.code)) continue;
        for (const re of kb.resistEdgesByTool.get(toolCode) ?? []) {
          if (re.resistance !== code) continue;
          risk.push({
            enemy,
            basis: "risk",
            tool: toolCode,
            resistance: code,
            mechanism: re.mechanism,
            contribution: -P.BLUNT_WEIGHT * tw * re.weight * ew,
            factors: { toolWeight: tw, edgeWeight: re.weight, enemyWeight: ew },
            ...viaField(census.viaOf(enemy, "resist", code)),
          });
        }
      }
      // ...and the same for what the candidate's damage RESTS ON (heroes): a
      // right-clicker into evasion / Mana Shield, lifesteal sustain into Mana Shield
      for (const [relCode, cw] of Object.entries(subject.tags?.reliance ?? {})) {
        if (cw <= 0) continue;
        for (const re of kb.resistEdgesByReliance.get(relCode) ?? []) {
          if (re.resistance !== code) continue;
          risk.push({
            enemy,
            basis: "risk",
            reliance: relCode,
            resistance: code,
            mechanism: re.mechanism,
            contribution: -P.BLUNT_WEIGHT * cw * re.weight * ew,
            factors: { relianceWeight: cw, edgeWeight: re.weight, enemyWeight: ew },
            ...viaField(census.viaOf(enemy, "resist", code)),
          });
        }
      }
    }

    out.push(...capped(resist, P.RESIST_CAP), ...capped(risk, P.RISK_CAP));
  }
}

function viaField(v: string[] | undefined): { via?: string[] } {
  return v?.length ? { via: v } : {};
}

/** scale a group of same-sign reasons so |sum| <= cap (keeps the mix, bounds the total). */
function capped(rs: Reason[], cap: number): Reason[] {
  const total = Math.abs(rs.reduce((s, r) => s + r.contribution, 0));
  if (total <= cap) return rs;
  const k = cap / total;
  return rs.map((r) => ({ ...r, contribution: r.contribution * k, notes: [...(r.notes ?? []), `capped x${round(k)}`] }));
}

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

function rankCompare(a: Recommendation, b: Recommendation): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.coverage.length !== a.coverage.length) {
    return b.coverage.length - a.coverage.length;
  }
  return a.label.localeCompare(b.label);
}

/** hero codes are snake_case; render a readable label (no hero-name table in MVP). */
function prettifyHero(code: string): string {
  return code
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------------------
//  Bans (ADR-065)
// ---------------------------------------------------------------------------

export interface BanSuggestion {
  hero: string;
  /** the hero's pick edge against our heroes, pp (heroEdge from the enemy's side). */
  edge: number;
  /** share of games the hero appears in (either team), from the matchup sample. */
  pickShare: number;
  /** expected cost avoided by the ban, pp: All Pick - pickShare / 2 (it lands on their side)
   *  x edge; Captain's Mode - the edge itself. */
  value: number;
  /** per our hero: the hero's edge against it. */
  vs: Array<{ hero: string; edge: number }>;
}

/** How often each hero is played: matchup games over opponents / 5 = its games in the
 *  sample; share = that / total matches (10 heroes per match). */
export function pickShares(kb: KnowledgeBase): Map<string, number> {
  const games = new Map<string, number>();
  let total = 0;
  for (const [h, row] of Object.entries(kb.matchups ?? {})) {
    let g = 0;
    for (const v of Object.values(row)) g += v[1];
    games.set(h, g / 5);
    total += g / 5;
  }
  const matches = total / 10;
  return new Map([...games].map(([h, g]) => [h, matches > 0 ? g / matches : 0]));
}

/** Heroes worth banning when we plan to play `ours` (our picked or planned heroes):
 *  each candidate scored as a pick against us (the enemy's side of heroEdge) and weighted by
 *  how likely the enemy is to take it. In ranked All Pick bans come before the picks, so
 *  `ours` is what you plan to play, not a finished lineup. `theirs` = enemy picks known so far. */
export interface BanOptions {
  /** "ap" (ranked All Pick, default): weighted by how often the hero is played - a pub
   *  enemy picks what they like. "cm" (Captain's Mode): the enemy captain picks on purpose,
   *  so the edge counts in full, but only for heroes that fit a position the enemy has not
   *  filled yet. */
  mode?: "ap" | "cm";
  /** heroes already banned. */
  banned?: string[];
}

export function banSuggestions(kb: KnowledgeBase, ours: string[], theirs: string[] = [], limit = 5, opts: BanOptions = {}): BanSuggestion[] {
  const own = [...new Set(ours)].filter((h) => kb.taxonomy.hero_tags[h]);
  if (!own.length) return [];
  const taken = new Set([...own, ...theirs, ...(opts.banned ?? [])]);
  const cm = opts.mode === "cm";
  const filled = new Set(cm && theirs.length ? assignPositions(kb, theirs.filter((h) => kb.taxonomy.hero_tags[h])).values() : []);
  const open = [1, 2, 3, 4, 5].filter((p) => !filled.has(p));
  const share = pickShares(kb);
  const out: BanSuggestion[] = [];
  for (const hero of Object.keys(kb.taxonomy.hero_tags)) {
    if (taken.has(hero)) continue;
    if (cm && !positionsOf(kb, hero).some((p) => open.includes(p))) continue;
    const rec = heroEdge(kb, { enemyHeroes: own, allyHeroes: theirs }, hero);
    const edge = rec?.edge?.total ?? 0;
    if (edge <= 0) continue;
    const p = share.get(hero) ?? 0;
    out.push({
      hero,
      edge: round(edge),
      pickShare: round3(p),
      value: round3(cm ? edge : (p / 2) * edge),
      vs: (rec?.edge?.byEnemy ?? []).map((b) => ({ hero: b.enemy, edge: round(b.edge) })),
    });
  }
  return out.sort((a, b) => b.value - a.value || b.edge - a.edge).slice(0, limit);
}

// ---------------------------------------------------------------------------
//  Pick review (ADR-065): the hero played, scored against the finished draft
// ---------------------------------------------------------------------------

export interface PickReview {
  hero: string;
  pos?: number;
  /** the hero's edge against the full enemy lineup with its four allies, pp. */
  score: number;
  /** place among the heroes the engine would rank for that position (1 = best); absent when
   *  the hero is not a candidate there (rare on the position). */
  rank?: number;
  of: number;
  /** the best candidates for the position, excluding the hero played. */
  top: Array<{ hero: string; score: number }>;
}

/** Hindsight check of one pick: every hero of the match is known here, while in All Pick
 *  some enemies were picked after it - the review says so. */
export function pickReview(kb: KnowledgeBase, hero: string, allies: string[], enemies: string[], pos?: number): PickReview | undefined {
  if (!kb.taxonomy.hero_tags[hero]) return undefined;
  const others = allies.filter((a) => a !== hero);
  const draft: DraftState = { enemyHeroes: enemies, allyHeroes: others, ...(pos ? { myRole: pos } : {}) };
  const all = resolve(kb, draft, { all: true }).heroes;
  const i = all.findIndex((r) => r.code === hero);
  const own = i >= 0 ? all[i]! : heroEdge(kb, draft, hero);
  return {
    hero,
    ...(pos ? { pos } : {}),
    score: round(own?.score ?? 0),
    ...(i >= 0 ? { rank: i + 1 } : {}),
    of: all.length,
    top: all.filter((r) => r.code !== hero).slice(0, 3).map((r) => ({ hero: r.code, score: round(r.score) })),
  };
}
