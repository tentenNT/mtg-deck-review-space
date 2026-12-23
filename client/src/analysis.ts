// packet.py / picklog.py / deck_review.py の計算をJSで再現したもの。
// データは埋め込みの precompute.json（TRK 341カード、トロフィーテンプレート等）。
// カードの roles / synergy は Scryfall Tagger（oracle-tags）を主、
// オラクルテキストのヒューリスティックを補として再計算した併用版。
import precompute from "./assets/precompute.json";
import { environmentLines, iihToPp, type StatsOverlay } from "./statsData";

export interface CardInfo {
  name_ja: string | null;
  cost: string;
  cmc: number;
  colors: string;
  // 色固有性。起動能力の色を含む（例: Warp Speed は colors=G、identity=GU）。
  identity: string;
  rarity: string;
  type: string;
  creature: boolean;
  spacecraft: boolean;
  land: boolean;
  // Scryfallのproduced_mana（例: "GU"）。土地のマナ源集計に使う。
  produced_mana: string;
  roles: string[];
  synergy: string[];
  // Scryfall Tagger の oracle タグ原文（roles / synergy の算出元）。
  tagger: string[];
  gih: number;
  // GIHの母数（引いた試合数）。取得できない場合は null（不明）。
  // 動的（17Lands取得値、PremierDraft全期間）と静的（公開データセット
  // PremierDraftCombined、カタログ時点）では母集団が異なるため、
  // gih_source と併せて読み、混同しないこと。
  gih_n: number | null;
  // GIHの出典。未設定は静的事前計算の値。
  gih_source?: "stats" | "static";
  iih: number;
  // 17Lands取得値で差し替えた場合のみ入る（静的事前計算には無い）。
  oh?: number | null;
  gd?: number | null;
  alsa?: number | null;
  ata?: number | null;
  play_rate?: number | null;
  arch_gih: Record<string, number>;
  // 色別GIHの出典（色ペア単位）。全体GIHの gih_source とは独立に管理する。
  // 統計オーバーレイがある場合のみ入り、取得値で差し替えたペアは "stats"、
  // 色別統計に無く静的値が残ったペアは "static"。未設定は静的事前計算の値。
  arch_gih_source?: Record<string, "stats" | "static">;
  power_int: number | null;
  toughness_int: number | null;
  evasion: boolean;
}

interface Template {
  n: number;
  creatures: number;
  removal: number;
  tricks: number;
  dependent: number;
  lands: number;
  two_drop_creatures: number;
  early_creatures: number;
  evasion: number;
  early_power_ge3: number;
  avg_gih: number;
}

interface Precompute {
  dataset: string;
  catalog: string;
  format_mean_gih: number;
  cards: Record<string, CardInfo>;
  templates: Record<string, Template>;
  inclusion: Record<string, Record<string, number>>;
  premium_removal: Record<string, { name: string; gih: number }[]>;
  signposts: Record<string, string[]>;
  archetype_wr: Record<string, { wr: number; games: number }>;
}

const PRE = precompute as unknown as Precompute;
export const DATASET = PRE.dataset;
export const CATALOG = PRE.catalog;
export const FORMAT_MEAN_GIH = PRE.format_mean_gih;

const BASICS: Record<string, string> = {
  Plains: "W",
  Island: "U",
  Swamp: "B",
  Mountain: "R",
  Forest: "G",
};
export const BASIC_JA: Record<string, string> = {
  Plains: "平地",
  Island: "島",
  Swamp: "沼",
  Mountain: "山",
  Forest: "森",
};

export function normalize(name: string): string {
  let n = name.trim().toLowerCase();
  n = n.replace(/\s+/g, " ");
  // 三点リーダ表記ゆれ（"..." / ". . ." / "…"）を同一形へ正規化する。
  n = n.replace(/\s*(?:\.\s*){3}/g, " . . .").replace(/\s*…/g, " . . .");
  return n.trim();
}

const BY_NORM: Record<string, string> = {};
for (const name of Object.keys(PRE.cards)) BY_NORM[normalize(name)] = name;

export function resolve(name: string): string | undefined {
  if (name in PRE.cards) return name;
  return BY_NORM[normalize(name)];
}

export function parseDecklist(text: string): { main: [string, number][]; side: [string, number][] } {
  const main: [string, number][] = [];
  const side: [string, number][] = [];
  let section: "main" | "side" = "main";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.toLowerCase() === "deck") {
      section = "main";
      continue;
    }
    if (line.toLowerCase() === "sideboard") {
      section = "side";
      continue;
    }
    const m = line.match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const entry: [string, number] = [(m[2] ?? "").trim(), parseInt(m[1] ?? "0", 10)];
    (section === "main" ? main : side).push(entry);
  }
  return { main, side };
}

function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

export interface CardRow {
  name: string;
  count: number;
  info: CardInfo;
  archGih: number | null;
  // 表示ペアの色別GIHの出典。統計オーバーレイ無し・値なしは null。
  archGihSource: "stats" | "static" | null;
  inclusion: number;
}

export interface Analysis {
  // 主色ペア（統計比較の基準。トロフィーテンプレートや色ペア勝率に使う）。
  pair: string;
  // 表示用デッキカラー（17Lands新ルール準拠）。主色（唱えるカード4枚
  // 以上）を大文字、タッチ色を小文字で添える（例: BGu、BGU）。
  // 混色は源の多い側を選び、起動能力色は専用土地がある場合だけタッチ。
  displayPair: string;
  record: string;
  spells: number;
  lands: number;
  landNames: Record<string, number>;
  // 土地の色別マナ源数（基本土地＋produced_mana）。Cは無色源。
  manaSources: Record<string, number>;
  // 呪文の必須ピップ需要（色ピップと無色ピップ{C}）。
  manaPips: Record<string, number>;
  // 代替可能なピップ需要（ハイブリッド{W/U}、ファイレクシア{W/P}等）。
  manaAltPips: Record<string, number>;
  curve: [number, number][];
  creatures: number;
  removal: number;
  // 非クリーチャー除去（アーティファクト／エンチャント対象）。除去枚数には含めない。
  noncreatureRemoval: number;
  tricks: number;
  dependent: number;
  twoDrop: number;
  earlyCreatures: number;
  evasion: number;
  earlyPowerGe3: number;
  avgGih: number;
  // 初手に2マナ生物がある確率。未照合カードがある場合は算出不可として null。
  pOpen: number | null;
  // 照合済み枚数（呪文＋土地）と、未照合を含む宣言枚数。
  deckSize: number;
  declaredSize: number;
  missingCount: number;
  synergy: [string, number][];
  signposts: string[];
  haveSignposts: string[];
  flags: string[];
  missing: string[];
  rows: CardRow[];
  staples: { name: string; rate: number; info: CardInfo }[];
  sideCandidates: CardRow[];
  splashCandidates: CardRow[];
  premiumRemoval: { color: string; items: { name: string; gih: number }[] }[];
  template: Template | undefined;
  archetypeWr: number | undefined;
  // 環境平均GIH（17Lands取得値があれば母数加重、無ければ静的値）。
  formatMeanGih: number;
  // パケットの環境プロファイル節（キャッシュが無ければ空）。
  envLines: string[];
  // 出典行と、静的値へフォールバックした項目の注記。統計未取得なら空文字。
  statsSourceLine: string;
  statsFallbackNote: string;
  picklogFlags: string[];
  pick: PickAnalysis | null;
  // デッキ使用節の行（主対象・使用サマリー・差分）。単一デッキでは空。
  deckSection: string[];
}

export interface PickFlag {
  label: string;
  taken: string;
  takenGih: number;
  passed: string;
  passedGih: number;
  diff: number;
  reasons: string[];
  line: string;
}

export interface PassedOwnRemoval {
  label: string;
  taken: string;
  name: string;
  gih: number;
}

export interface PickAnalysis {
  // 照合できた全ピック数。
  total: number;
  // 比較可能なピック数（基本土地を除く流したカードが1枚以上あるピック）。
  comparable: number;
  packTop: number;
  inColorTop: number;
  // 自色内で比較可能なピック数（自色の流したカードが1枚以上あるピック）。
  inColorComparable: number;
  flags: PickFlag[];
  passedOwnRemoval: PassedOwnRemoval[];
  passedOwnRemovalScenes: number;
  // 自色除去（環境平均GIH以上）がパックに提示された場面数と、そのうち取った場面数。
  // 除去不足の主因（提示の少なさ／流した判断）を切り分ける分母になる。
  removalOfferScenes: number;
  removalTakenScenes: number;
  advice: string[];
}

// カード名から事前計算情報を引く（モックドラフトのカード表示用）。
export function cardInfoOf(name: string): CardInfo | undefined {
  const resolved = resolve(name);
  return resolved ? PRE.cards[resolved] : undefined;
}

export function jaName(name: string): string {
  // 省略記号の表記ゆれ（"..." / ". . ." / "…"）を正規化して引く。
  // 直接引くと "Set Phasers to..." 形式で日本語名が出ない。
  const resolved = resolve(name);
  return (resolved ? PRE.cards[resolved]?.name_ja : undefined) ?? name;
}

export function dispName(name: string): string {
  const resolved = resolve(name);
  const ja = resolved ? PRE.cards[resolved]?.name_ja : undefined;
  return ja ? `${ja}(${name})` : `${name}［英語名］`;
}


// Python の format(x, ".1f") と同じ丸め（2進浮動小数点の正確な値に対する偶数丸め）。
export function fmt1(v: number): string {
  const sign = v < 0 ? "-" : "";
  const s = Math.abs(v).toFixed(20);
  const [intPart = "0", fracPart = ""] = s.split(".");
  const tenth = Number(fracPart[0] ?? "0");
  const rest = fracPart.slice(1);
  let up = false;
  if (rest > "5000000000000000000") up = true;
  else if (rest === "5000000000000000000") up = tenth % 2 === 1;
  let units = Number(intPart) * 10 + tenth + (up ? 1 : 0);
  const whole = Math.floor(units / 10);
  units = units % 10;
  return `${sign}${whole}.${units}`;
}

// Python の format(x, ".0f") と同じ丸め（偶数丸め）。採用率%の表示に使う。
export function fmt0(v: number): string {
  const sign = v < 0 ? "-" : "";
  const s = Math.abs(v).toFixed(20);
  const [intPart = "0", fracPart = ""] = s.split(".");
  let n = Number(intPart);
  if (fracPart > "50000000000000000000") n += 1;
  else if (fracPart === "50000000000000000000" && n % 2 === 1) n += 1;
  return `${sign}${n}`;
}

const REMOVAL_ROLES = new Set(["removal", "removal_conditional", "bite"]);
const TRICK_ROLES = new Set(["trick", "aura_trick"]);
const DEPENDENT_ROLES = new Set(["trick", "aura_trick", "bite"]);

const MANA_COLORS = ["W", "U", "B", "R", "G", "C"] as const;

// マナ要求は「必須」と「代替可能」に分けて数える。
// - 必須: {W}〜{G} の色ピップと {C} の無色ピップ。その色（無色）の
//   マナでしか払えない。汎用マナ {1} はどちらでもないため数えない。
// - 代替可能: ハイブリッド {W/U}（どちらか一方の色で払える）、
//   ファイレクシア {W/P}（ライフ2点でも払える）、2色混成 {2/W}
//   （汎用2点でも払える）。必須ピップへ分配して不足判定に流用しない。
export interface ManaRequirements {
  required: Record<string, number>;
  alternative: Record<string, number>;
}

export function manaRequirementsOf(cost: string | null | undefined): ManaRequirements {
  const required: Record<string, number> = {};
  const alternative: Record<string, number> = {};
  for (const m of (cost ?? "").matchAll(/\{([^}]+)\}/g)) {
    const symbol = m[1] ?? "";
    const parts = symbol.split("/");
    if (parts.length === 1) {
      if ("WUBRGC".includes(symbol)) required[symbol] = (required[symbol] ?? 0) + 1;
    } else if (parts.length === 2) {
      // ハイブリッドは色順を正規化して同じ要求としてまとめる。
      const key =
        parts.every((p) => "WUBRG".includes(p))
          ? [...parts].sort((a, b) => "WUBRG".indexOf(a) - "WUBRG".indexOf(b)).join("/")
          : symbol;
      alternative[key] = (alternative[key] ?? 0) + 1;
    }
  }
  return { required, alternative };
}

// マナ源不足のフラグ。必須ピップは色ごとに、ハイブリッドは
// どちらの色の源も無い場合だけ不足とする。ファイレクシアと
// 2色混成はライフ／汎用マナで代替できるため不足に数えない。
export function manaFlags(
  pair: string,
  manaSources: Record<string, number>,
  manaPips: Record<string, number>,
  manaAltPips: Record<string, number>,
): string[] {
  const flags: string[] = [];
  for (const c of "WUBRG") {
    const pips = manaPips[c] ?? 0;
    const sources = manaSources[c] ?? 0;
    if (pips > 0 && sources === 0) {
      flags.push(`マナ源なし: ${c}ピップ${fmt1(pips)}に対し${c}源0`);
    } else if (pips > 0 && !pair.includes(c) && sources <= 2) {
      flags.push(`スプラッシュ源不足: ${c}ピップ${fmt1(pips)}に対し${c}源${sources}`);
    }
  }
  const colorlessPips = manaPips.C ?? 0;
  if (colorlessPips > 0 && (manaSources.C ?? 0) === 0) {
    flags.push(`マナ源なし: Cピップ${fmt1(colorlessPips)}に対しC源0`);
  }
  for (const [key, n] of Object.entries(manaAltPips)) {
    const parts = key.split("/");
    if (parts.length === 2 && parts.every((p) => "WUBRG".includes(p))) {
      if (parts.every((p) => (manaSources[p] ?? 0) === 0)) {
        flags.push(
          `マナ源なし: {${key}}ピップ${fmt1(n)}に対し${parts.map((p) => `${p}源0`).join("・")}`,
        );
      }
    }
  }
  return flags;
}

// 代替ピップの表示文字列（例: "W/U2 W/P1"）。無ければ空文字。
export function manaAltStr(manaAltPips: Record<string, number>): string {
  return Object.entries(manaAltPips)
    .filter(([, n]) => n > 0)
    .map(([key, n]) => `${key}${fmt1(n)}`)
    .join(" ");
}

// 唱えるために必要な色とピップ数（17Lands公式の色分類ルール準拠）。
// - 必須ピップの色を数える。混色（ハイブリッド）は土地源の多い側を
//   1つ選ぶ。同数なら必須カードの多い側、それも同数ならWUBRG順。
// - ファイレクシア／2色混成は色を要求しない。
// - 分割カードは唱えられる側（土地源でピップを賄える側）だけを数える。
//   両側とも唱えられる場合は先の側、どちらも唱えられない場合は空。
// - コスト情報が欠損している場合だけ colors をフォールバックに使う。
//   コストがあって必須色要求が無いカードを colors で数え直さない。
function halfDemandsOf(
  cost: string,
  manaSources: Record<string, number>,
  requiredTotals: Record<string, number>,
): { demand: Record<string, number>; requiredColors: string[]; castable: boolean }[] {
  return cost.split("//").map((half) => {
    const req = manaRequirementsOf(half);
    const demand: Record<string, number> = {};
    const requiredColors: string[] = [];
    for (const c of "WUBRG") {
      if ((req.required[c] ?? 0) > 0) {
        demand[c] = req.required[c] ?? 0;
        requiredColors.push(c);
      }
    }
    for (const [key, count] of Object.entries(req.alternative)) {
      const parts = key.split("/");
      if (parts.length !== 2 || !parts.every((p) => "WUBRG".includes(p))) {
        continue;
      }
      const [a, b] = parts as [string, string];
      const score = (c: string) =>
        (manaSources[c] ?? 0) * 1000 + (requiredTotals[c] ?? 0);
      const chosen = score(a) >= score(b) ? a : b;
      demand[chosen] = (demand[chosen] ?? 0) + count;
    }
    // 唱えられるかは混色の選択に依存させず判定する。必須ピップを
    // 差し引いた残りの源を、複数の混色シンボルへ重複なく割り当て
    // られるかを確認する（同じ源を2つのシンボルに使わない）。
    const remaining: Record<string, number> = {};
    let castable = true;
    for (const c of "WUBRG") {
      remaining[c] = (manaSources[c] ?? 0) - (req.required[c] ?? 0);
      if ((remaining[c] ?? 0) < 0) castable = false;
    }
    const hybridSymbols: [string, string][] = [];
    for (const [key, count] of Object.entries(req.alternative)) {
      const parts = key.split("/");
      if (parts.length !== 2 || !parts.every((x) => "WUBRG".includes(x))) {
        continue;
      }
      for (let i = 0; i < count; i++) {
        hybridSymbols.push(parts as [string, string]);
      }
    }
    const assign = (index: number): boolean => {
      if (index >= hybridSymbols.length) return true;
      const [a, b] = hybridSymbols[index] as [string, string];
      for (const c of [a, b]) {
        if ((remaining[c] ?? 0) > 0) {
          remaining[c] = (remaining[c] ?? 0) - 1;
          if (assign(index + 1)) return true;
          remaining[c] = (remaining[c] ?? 0) + 1;
        }
      }
      return false;
    };
    if (castable && !assign(0)) castable = false;
    return { demand, requiredColors, castable };
  });
}

function chosenHalf(
  cost: string,
  manaSources: Record<string, number>,
  requiredTotals: Record<string, number>,
): { demand: Record<string, number>; requiredColors: string[]; castable: boolean } {
  const halves = halfDemandsOf(cost, manaSources, requiredTotals);
  if (halves.length === 1) return halves[0] ?? { demand: {}, requiredColors: [], castable: false };
  const castable = halves.filter((half) => half.castable);
  return castable[0] ?? { demand: {}, requiredColors: [], castable: false };
}

export function castDemandOf(
  cost: string | null | undefined,
  colors: string | undefined,
  manaSources: Record<string, number>,
  requiredTotals: Record<string, number>,
): Record<string, number> {
  if (!cost) {
    const demand: Record<string, number> = {};
    for (const c of colors ?? "") {
      if ("WUBRG".includes(c)) demand[c] = 1;
    }
    return demand;
  }
  return chosenHalf(cost, manaSources, requiredTotals).demand;
}

// 混色の同数時タイブレークに使う必須色の集計対象。混色シンボル自身の
// 選択結果には依存させず、必須ピップの色だけを返す。分割カードは
// 実際に唱えられる側だけを対象とし、唱えられない側は数えない。
// castDemandOf と同じ半分選択を共有し、扱いが食い違わないようにする。
export function demandColorsOf(
  cost: string | null | undefined,
  manaSources: Record<string, number>,
): string[] {
  if (!cost) return [];
  return chosenHalf(cost, manaSources, {}).requiredColors;
}

// 実際に唱えられるかの判定。分類上どの色に数えるか（castDemandOf）とは
// 分離する。混色シンボルは両色に分けて支払えるため、分類用に選んだ色の
// ピップ数をそのまま支払い可能性の判定に流用しない。
export function castableOf(
  cost: string | null | undefined,
  manaSources: Record<string, number>,
): boolean {
  if (!cost) return true;
  return chosenHalf(cost, manaSources, {}).castable;
}

// 静的値へ代替した範囲の注記。項目単位（保持データなし・充足不足）と
// カード単位（対応付かない・GIH欠落で静的値を使ったカード）を分けて書く。
function fallbackNoteOf(stats: StatsOverlay, rows: CardRow[], pair: string): string {
  const parts: string[] = [];
  if (stats.fallbackKeys.length > 0) {
    parts.push(
      `分析へ適用できなかった項目（${stats.fallbackKeys.join(", ")}）は静的事前計算（${PRE.dataset} カタログ${PRE.catalog}）の数値で代替`,
    );
  }
  parts.push(...stats.fallbackNotes);
  const staticCards = rows.filter((r) => r.info.gih_source === "static").length;
  if (stats.cardAll && staticCards > 0) {
    parts.push(
      `カード評価の一部（デッキ内${staticCards}種）は静的事前計算の数値（カード行に「静的」と表示）`,
    );
  }
  // 色別GIHは全体GIHと出典が独立する。色別統計があってもカード単位で
  // 欠けていれば静的値が残るため、その範囲を別に明示する。
  const staticArchCards = rows.filter((r) => r.archGihSource === "static").length;
  if (stats.cardByPair.has(pair) && staticArchCards > 0) {
    parts.push(
      `${pair}GIHの一部（デッキ内${staticArchCards}種）は色別統計に無いため静的事前計算の数値（カード行に「静的」と表示）`,
    );
  }
  return parts.join("。");
}

export function analyze(
  deckText: string,
  record: string,
  picklogText: string,
  deckSection: string[] = [],
  stats: StatsOverlay | null = null,
): Analysis {
  // カードの数値は、17Landsキャッシュがある分だけ取得値で上書きする。
  // 対応付かないカード・nullの項目は静的事前計算の値を残す。
  // 役割・日本語名・コスト等の素性は静的値のまま（Issue #30）。
  const infoCache = new Map<string, CardInfo>();
  const infoOf = (name: string): CardInfo | undefined => {
    const base = PRE.cards[name];
    if (!base) return undefined;
    if (!stats?.cardAll && (!stats || stats.cardByPair.size === 0)) {
      // 統計オーバーレイがあるのにカード評価が無い場合は、静的値である
      // ことをカード行でも識別できるよう出典を付ける。
      return stats
        ? {
            ...base,
            gih_n: base.gih_n !== null && base.gih_n > 0 ? base.gih_n : null,
            gih_source: "static" as const,
            arch_gih_source: Object.fromEntries(
              Object.keys(base.arch_gih).map((pair) => [pair, "static" as const]),
            ),
          }
        : base;
    }
    const cached = infoCache.get(name);
    if (cached) return cached;
    const row = stats.cardAll?.get(normalize(name));
    const archGih: Record<string, number> = { ...base.arch_gih };
    // 色別GIHの出典は色ペア・カード単位で独立管理する。色別統計に無い
    // カードは静的値が残るため、全体GIHが取得値でも色別は静的と分かる
    // ようにする（取得値のように見せない）。
    const archGihSource: Record<string, "stats" | "static"> = Object.fromEntries(
      Object.keys(base.arch_gih).map((pair) => [pair, "static" as const]),
    );
    for (const [pair, map] of stats.cardByPair) {
      const archRow = map.get(normalize(name));
      if (archRow && archRow.gih !== null) {
        archGih[pair] = archRow.gih;
        archGihSource[pair] = "stats";
      }
    }
    // GIHと母数は同じ出典の組で使う。取得値のGIHに静的母数を付けたり、
    // 静的GIHに取得母数を付けたりしない（母集団が異なるため）。
    const merged: CardInfo =
      row && row.gih !== null
        ? {
            ...base,
            gih: row.gih,
            gih_n: row.gihN,
            gih_source: "stats",
            iih: iihToPp(row) ?? base.iih,
            arch_gih: archGih,
            arch_gih_source: archGihSource,
            oh: row.oh,
            gd: row.gd,
            alsa: row.alsa,
            ata: row.ata,
            play_rate: row.playRate,
          }
        : {
            ...base,
            gih_n: base.gih_n !== null && base.gih_n > 0 ? base.gih_n : null,
            gih_source: "static",
            arch_gih: archGih,
            arch_gih_source: archGihSource,
          };
    infoCache.set(name, merged);
    return merged;
  };
  const formatMeanGih = stats?.formatMeanGih ?? PRE.format_mean_gih;
  const { main, side: sideList } = parseDecklist(deckText);
  const spells: [string, number][] = [];
  let lands = 0;
  const missing: string[] = [];
  let missingCount = 0;
  const landNames: Record<string, number> = {};
  const manaSources: Record<string, number> = {};
  const addSource = (color: string, n: number) => {
    manaSources[color] = (manaSources[color] ?? 0) + n;
  };
  for (const [name, n] of main) {
    if (name in BASICS) {
      lands += n;
      landNames[name] = (landNames[name] ?? 0) + n;
      addSource(BASICS[name] as string, n);
      continue;
    }
    const r = resolve(name);
    if (r === undefined) {
      missing.push(name);
      missingCount += n;
      continue;
    }
    const info = infoOf(r);
    if (info?.land) {
      lands += n;
      landNames[r] = (landNames[r] ?? 0) + n;
      // 基本土地でない土地も produced_mana でマナ源として数える（Issue #15）。
      // 土地サイクリングや土地サーチ等の呪文は、数え方の検討が済むまで含めない。
      for (const c of info.produced_mana ?? "") {
        if ("WUBRGC".includes(c)) addSource(c, n);
      }
    } else {
      spells.push([r, n]);
    }
  }
  const side: [string, number][] = [];
  for (const [name, n] of sideList) {
    const r = resolve(name);
    if (r !== undefined) side.push([r, n]);
  }

  // デッキカラー分類（17Lands公式ブログの新ルールに統一）。
  // 1. 混色（ハイブリッド）は土地源の多い側の色を1つ選んで数える。
  // 2. 起動能力の色（色固有性にだけある色）は、その色の土地源がある
  //    場合だけタッチとして数え、主色にはならない。
  // 3. 色は、その色の最大ピップ数を土地源で賄える場合だけ数える。
  //    主色・タッチを問わず、源が足りない色は無視する。土地以外の
  //    源は数えない（マナ源集計と同じ方針）。唱えられない多色カードは
  //    部分的なタッチとして数えず、カードごと除外する。
  // 主色は唱えるのに必要なカード4枚以上、タッチは3枚以下。
  // 表示用カラーと統計参照用の主色ペアは独立に決める。
  const castCounts: Record<string, number> = {};
  const requiredTotals: Record<string, number> = {};
  for (const [name, n] of spells) {
    for (const c of demandColorsOf(infoOf(name)?.cost, manaSources)) {
      requiredTotals[c] = (requiredTotals[c] ?? 0) + n;
    }
  }
  for (const [name, n] of spells) {
    const info = infoOf(name);
    const demand = castDemandOf(
      info?.cost,
      info?.colors,
      manaSources,
      requiredTotals,
    );
    // 唱えられないカードは色分類から除外する（多色カードの部分タッチ防止）。
    // 支払い可能性は分類用の色選択とは分けて判定する。コスト欠損時は
    // フォールバックした色の源があるかで判定する。
    const castable = info?.cost
      ? castableOf(info.cost, manaSources)
      : Object.entries(demand).every(
          ([c, pips]) => (manaSources[c] ?? 0) >= pips,
        );
    if (!castable) continue;
    for (const c of Object.keys(demand)) {
      castCounts[c] = (castCounts[c] ?? 0) + n;
    }
  }
  const byCountThenColor = (a: string, b: string) =>
    (castCounts[b] ?? 0) - (castCounts[a] ?? 0) ||
    "WUBRG".indexOf(a) - "WUBRG".indexOf(b);
  const castColors = Object.keys(castCounts).sort(byCountThenColor);
  const mainColors = castColors.filter((c) => (castCounts[c] ?? 0) >= 4);
  const splashColors = castColors.filter((c) => (castCounts[c] ?? 0) <= 3);
  // 起動能力の色: 色固有性にあり、唱える色にも土地の produced_mana にも
  // 無い色。その色の土地源がある場合だけタッチとして数える。
  const abilitySplash = new Set<string>();
  const deckCards: [string, number][] = [
    ...spells,
    ...Object.entries(landNames),
  ];
  for (const [name] of deckCards) {
    const info = infoOf(name);
    if (!info) continue;
    for (const c of info.identity ?? "") {
      if (!"WUBRG".includes(c)) continue;
      if ((castCounts[c] ?? 0) > 0) continue;
      if ((info.colors ?? "").includes(c)) continue;
      if ((info.produced_mana ?? "").includes(c)) continue;
      if ((manaSources[c] ?? 0) > 0) abilitySplash.add(c);
    }
  }
  // 統計参照用の主色ペアは主色の上位2色。主色が足りなければ
  // 唱えるカードの多い色で補う（表示用カラーとは独立）。
  const pairColors = [...mainColors, ...castColors.filter((c) => !mainColors.includes(c))]
    .slice(0, 2)
    .sort((a, b) => "WUBRG".indexOf(a) - "WUBRG".indexOf(b));
  const pair = pairColors.join("");
  const upperColors = mainColors
    .slice()
    .sort((a, b) => "WUBRG".indexOf(a) - "WUBRG".indexOf(b));
  const lowerColors = [...new Set([...splashColors, ...abilitySplash])]
    .filter((c) => !upperColors.includes(c))
    .sort((a, b) => "WUBRG".indexOf(a) - "WUBRG".indexOf(b));
  const displayPair =
    upperColors.join("") + lowerColors.map((c) => c.toLowerCase()).join("");
  const tmpl = PRE.templates[pair];
  const wr = PRE.archetype_wr[pair];
  const archRow = stats?.archetypes?.find((r) => r.pair === pair);

  let creatures = 0;
  let removal = 0;
  let noncreatureRemoval = 0;
  let tricks = 0;
  let dependent = 0;
  let twoDrop = 0;
  let earlyCreatures = 0;
  let evasion = 0;
  let earlyPowerGe3 = 0;
  const curveMap: Record<number, number> = {};
  let gihSum = 0;
  let gihW = 0;
  const manaPips: Record<string, number> = {};
  const manaAltPips: Record<string, number> = {};
  const syn: Record<string, number> = {};
    // 採用率は色別キャッシュのplay_rateを優先し、無ければ静的値を使う。
  const incl: Record<string, number> = { ...(PRE.inclusion[pair] ?? {}) };
  const pairCards = stats?.cardByPair.get(pair);
  if (pairCards) {
    for (const name of Object.keys(PRE.cards)) {
      const row = pairCards.get(normalize(name));
      if (row && row.playRate !== null) incl[name] = row.playRate;
    }
  }
  const rows: CardRow[] = [];

  for (const [name, n] of spells) {
    const info = infoOf(name);
    if (!info) continue;
    curveMap[info.cmc] = (curveMap[info.cmc] ?? 0) + n;
    if (info.creature) {
      creatures += n;
      if (info.cmc === 2) twoDrop += n;
      if (info.cmc <= 3) {
        earlyCreatures += n;
        if (info.power_int !== null && info.power_int >= 3) earlyPowerGe3 += n;
      }
      if (info.evasion) evasion += n;
    }
    const roles = new Set(info.roles);
    if ([...roles].some((r) => REMOVAL_ROLES.has(r))) removal += n;
    if (roles.has("removal_noncreature")) noncreatureRemoval += n;
    if ([...roles].some((r) => TRICK_ROLES.has(r))) tricks += n;
    if ([...roles].some((r) => DEPENDENT_ROLES.has(r)) && !info.creature) dependent += n;
    for (const s of info.synergy) syn[s] = (syn[s] ?? 0) + n;
    const req = manaRequirementsOf(info.cost);
    for (const [c, p] of Object.entries(req.required)) {
      manaPips[c] = (manaPips[c] ?? 0) + p * n;
    }
    for (const [key, p] of Object.entries(req.alternative)) {
      manaAltPips[key] = (manaAltPips[key] ?? 0) + p * n;
    }
    gihSum += info.gih * n;
    gihW += n;
    rows.push({
      name,
      count: n,
      info,
      archGih: info.arch_gih[pair] ?? null,
      archGihSource:
        info.arch_gih[pair] !== undefined ? (info.arch_gih_source?.[pair] ?? null) : null,
      inclusion: incl[name] ?? 0,
    });
  }
  const avgGih = gihW ? gihSum / gihW : 0;
  const spellCount = spells.reduce((a, [, n]) => a + n, 0);
  const deckSize = spellCount + lands;
  const declaredSize = deckSize + missingCount;
  // 未照合カードがあると実際のデッキ構成が分からないため、確率は算出不可とする。
  // 縮んだ枚数で計算した値を完全なデッキの確率として出さない。
  const pOpen =
    missingCount > 0
      ? null
      : deckSize >= 7
        ? 1 - comb(deckSize - twoDrop, 7) / comb(deckSize, 7)
        : 0;

  const flags: string[] = [];
  if (tmpl && removal <= tmpl.removal - 2) flags.push(`除去不足: ${removal}枚 vs 中央値${tmpl.removal}`);
  if (dependent >= 5) flags.push(`自クリーチャー依存過多: ${dependent}枚`);
  if (tmpl && twoDrop < tmpl.two_drop_creatures)
    flags.push(`2マナ生物不足: ${twoDrop}枚 vs 中央値${tmpl.two_drop_creatures}`);
  if ((syn["landfall_payoff"] ?? 0) >= 2 && (syn["landfall_enabler"] ?? 0) <= 2)
    flags.push(`土地落下: 報酬${syn["landfall_payoff"]}に対し誘発源${syn["landfall_enabler"] ?? 0}`);
  if (
    tmpl &&
    (earlyCreatures <= (tmpl.early_creatures ?? 99) - 2 || evasion <= (tmpl.evasion ?? 99) - 2)
  )
    flags.push(
      `戦闘強制圧力不足: 序盤生物${earlyCreatures}（中央値${tmpl.early_creatures}）/ 回避${evasion}（中央値${tmpl.evasion}）`,
    );
  if (missing.length) flags.push(`照合不可: ${missing.join(", ")}（${missingCount}枚）`);
  flags.push(...manaFlags(pair, manaSources, manaPips, manaAltPips));

  const have = new Set(spells.map(([nm]) => nm));
  const staples = Object.entries(incl)
    .filter(([nm, r]) => r >= 0.4 && !have.has(nm) && infoOf(nm))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([nm, r]) => ({ name: nm, rate: r, info: infoOf(nm) as CardInfo }));

  const pairSet = new Set(pair.split(""));
  const toRow = ([nm, n]: [string, number]): CardRow => {
    const info = infoOf(nm) as CardInfo;
    return {
      name: nm,
      count: n,
      info,
      archGih: info.arch_gih[pair] ?? null,
      archGihSource:
        info.arch_gih[pair] !== undefined ? (info.arch_gih_source?.[pair] ?? null) : null,
      inclusion: incl[nm] ?? 0,
    };
  };
  const sideCandidates = side
    .filter(([nm]) => {
      const info = infoOf(nm);
      return info && [...info.colors].every((c) => pairSet.has(c)) && !info.land;
    })
    .map(toRow)
    .sort((a, b) => b.info.gih - a.info.gih)
    .slice(0, 6);
  const splashCandidates = side
    .filter(([nm]) => {
      const info = infoOf(nm);
      return (
        info &&
        info.colors.length > 0 &&
        ![...info.colors].every((c) => pairSet.has(c)) &&
        info.roles.some((r) => REMOVAL_ROLES.has(r))
      );
    })
    .map(toRow);

  const sp = PRE.signposts[pair] ?? [];
  const pick = picklogText.trim()
    ? analyzePicks(picklogText, pair, flags.some((f) => f.startsWith("除去不足")), stats)
    : null;
  // 環境の除去（自色の上位）は、取得値がある場合はGIH順で再計算する。
  const premiumRemoval = pair.split("").map((c) => {
    if (!stats?.cardAll) return { color: c, items: PRE.premium_removal[c] ?? [] };
    const items = Object.keys(PRE.cards)
      .map((name) => ({ name, info: infoOf(name) as CardInfo }))
      .filter(
        ({ info }) =>
          info.colors.includes(c) && info.roles.some((r) => REMOVAL_ROLES.has(r)),
      )
      .sort((a, b) => b.info.gih - a.info.gih)
      .slice(0, 4)
      .map(({ name, info }) => ({ name, gih: info.gih }));
    return { color: c, items };
  });

  return {
    pair,
    displayPair,
    record,
    spells: spellCount,
    lands,
    landNames,
    manaSources,
    manaPips,
    manaAltPips,
    curve: Object.entries(curveMap)
      .map(([k, v]) => [Number(k), v] as [number, number])
      .sort((a, b) => a[0] - b[0]),
    creatures,
    removal,
    noncreatureRemoval,
    tricks,
    dependent,
    twoDrop,
    earlyCreatures,
    evasion,
    earlyPowerGe3,
    avgGih,
    pOpen,
    deckSize,
    declaredSize,
    missingCount,
    synergy: Object.entries(syn).sort((a, b) => b[1] - a[1]),
    signposts: sp.map(jaName),
    haveSignposts: sp.filter((s) => have.has(s)).map(jaName),
    flags,
    missing,
    rows: [...rows].sort((a, b) => a.info.gih - b.info.gih),
    staples,
    sideCandidates,
    splashCandidates,
    premiumRemoval,
    template: tmpl,
    archetypeWr: archRow?.wr ?? wr?.wr,
    formatMeanGih,
    envLines: stats ? environmentLines(stats, pair) : [],
    statsSourceLine: stats ? stats.sourceLine : "",
    statsFallbackNote: stats ? fallbackNoteOf(stats, rows, pair) : "",
    picklogFlags: pick ? pick.flags.map((f) => f.line) : [],
    pick,
    deckSection,
  };
}

const BASIC_LANDS = new Set(["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"]);
// 照合できない基本土地名（データに無いWastes等）を未照合と誤認しないための正規化済み集合。
const BASIC_LAND_NAMES_NORM = new Set([...BASIC_LANDS].map((n) => normalize(n)));

interface ParsedPick {
  pack: number;
  pick: number;
  taken: string;
  passedRaw: string;
}

function parsePicklog(text: string): ParsedPick[] {
  const picks: ParsedPick[] = [];
  let cur: ParsedPick | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^P(\d+)P(\d+)\s*(?:取[:：])?\s*(.+)$/);
    if (m) {
      cur = {
        pack: parseInt(m[1] ?? "0", 10),
        pick: parseInt(m[2] ?? "0", 10),
        taken: (m[3] ?? "").trim(),
        passedRaw: "",
      };
      picks.push(cur);
      continue;
    }
    const m2 = line.match(/^流[:：]\s*(.+)$/);
    if (m2 && cur) cur.passedRaw = (m2[1] ?? "").trim();
  }
  return picks;
}

// 新形式は「、」区切り。旧形式（カンマ区切り）は断片を再結合して解決し、
// カンマ入りカード名（70,000 Light-Years from Home 等）を壊さない。
// 正本は ~/workspace/mtg-deck-eval-2026-12-20/picklog.py の split_passed。
function splitPassed(raw: string): string[] {
  if (!raw) return [];
  if (raw.includes("、")) {
    return raw
      .split("、")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const out: string[] = [];
  let buf = "";
  for (const frag of raw.split(", ")) {
    buf = buf ? `${buf}, ${frag}` : frag;
    if (resolve(buf) !== undefined) {
      out.push(buf);
      buf = "";
    }
  }
  if (buf) out.push(buf);
  return out;
}

// ピック考慮の集計・旗立て・規則ベースのアドバイス文。
// 旗立て規則は picklog.py と一致させる: 流した除去が取ったカード+3pp以上、
// 流した最上位が+5pp以上、最大8件。基本土地は比較から除外する。
export function analyzePicks(
  text: string,
  pair: string,
  deckRemovalShort: boolean,
  stats: StatsOverlay | null = null,
): PickAnalysis {
  // ピックレビューは全体GIHだけで判定する。色別GIHは母数が異なり単純比較
  // できないため、ドラフト分析には使わない（Issue #16・#30）。
  const gih = (name: string) => {
    const row = stats?.cardAll?.get(normalize(name));
    return row?.gih ?? PRE.cards[name]?.gih ?? 0;
  };
  const formatMeanGih = stats?.formatMeanGih ?? FORMAT_MEAN_GIH;
  const pairSet = new Set(pair.split(""));
  const inColor = (name: string) =>
    [...(PRE.cards[name]?.colors ?? "")].every((c) => pairSet.has(c));

  let total = 0;
  let comparable = 0;
  let packTop = 0;
  let inColorTop = 0;
  let inColorComparable = 0;
  const flagged: PickFlag[] = [];
  const passedOwnRemoval: PassedOwnRemoval[] = [];
  let removalOfferScenes = 0;
  let removalTakenScenes = 0;

  for (const p of parsePicklog(text)) {
    const taken = resolve(p.taken);
    if (taken === undefined) continue;
    const label = `P${p.pack}P${p.pick}`;
    // 基本土地は比較対象から除外する。基本土地以外の流したカードに未照合が
    // 1枚でもあれば、比較対象の一部が欠落しているため、そのピック全体を
    // 比較不能として扱う（照合できた分だけで集計しない）。
    const passed: string[] = [];
    let hasUnresolvedPassed = false;
    for (const rawName of splitPassed(p.passedRaw)) {
      const r = resolve(rawName);
      if (r === undefined) {
        if (!BASIC_LAND_NAMES_NORM.has(normalize(rawName))) hasUnresolvedPassed = true;
        continue;
      }
      if (!BASIC_LANDS.has(r)) passed.push(r);
    }
    total += 1;
    // 比較対象がないピック（流したカードが空、基本土地のみ、または未照合を含む）は
    // 空虚に「1位」へ数えない。分母・分子とも比較可能なピックだけを対象にする。
    const inColorPassed = passed.filter(inColor);
    const comparablePick = !hasUnresolvedPassed && passed.length > 0;
    if (comparablePick) {
      comparable += 1;
      if (passed.every((x) => gih(taken) >= gih(x))) packTop += 1;
    }
    if (comparablePick && inColor(taken) && inColorPassed.length > 0) {
      inColorComparable += 1;
      if (inColorPassed.every((x) => gih(taken) >= gih(x))) inColorTop += 1;
    }
    // 未照合を含むピックは、比較集計だけでなく後続のピック評価（流した自色除去の
    // 集計と旗立て）からも除外する。一部だけ照合できた情報を根拠に評価・助言を
    // 生成しないため、全分析項目で未照合の扱いを一貫させる。
    if (hasUnresolvedPassed) continue;
    // 自色除去は、環境平均GIH以上のものだけを「実質的な場面」として数える。
    // 流した場面だけでなく、提示された場面と取った場面も数え、除去不足の
    // 主因（提示の少なさ／流した判断）を切り分ける分母にする。
    const isOwnRemoval = (name: string) => {
      const info = PRE.cards[name];
      return (
        info !== undefined &&
        inColor(name) &&
        info.roles.some((r) => REMOVAL_ROLES.has(r)) &&
        gih(name) >= formatMeanGih
      );
    };
    const takenIsOwnRemoval = isOwnRemoval(taken);
    let passedHasOwnRemoval = false;
    for (const cand of passed) {
      if (isOwnRemoval(cand)) {
        passedHasOwnRemoval = true;
        passedOwnRemoval.push({ label, taken, name: cand, gih: gih(cand) });
      }
    }
    if (takenIsOwnRemoval) removalTakenScenes += 1;
    if (takenIsOwnRemoval || passedHasOwnRemoval) removalOfferScenes += 1;
    if (BASIC_LANDS.has(taken) || !passed.length) continue;
    const best = passed.reduce((a, b) => (gih(b) > gih(a) ? b : a));
    const reasons: string[] = [];
    const reasonCards: string[] = [];
    for (const cand of passed) {
      const info = PRE.cards[cand];
      if (info && info.roles.some((r) => REMOVAL_ROLES.has(r)) && gih(cand) >= gih(taken) + 0.03) {
        reasons.push(`流した除去 ${jaName(cand)} GIH${fmt1(gih(cand) * 100)}`);
        reasonCards.push(cand);
      }
    }
    if (gih(best) >= gih(taken) + 0.05) {
      reasons.push(`流した最上位 ${jaName(best)} GIH${fmt1(gih(best) * 100)}`);
      reasonCards.push(best);
    }
    if (reasons.length) {
      const rep = reasonCards.reduce((a, b) => (gih(b) > gih(a) ? b : a));
      flagged.push({
        label,
        taken,
        takenGih: gih(taken),
        passed: rep,
        passedGih: gih(rep),
        diff: gih(rep) - gih(taken),
        reasons,
        line: `${label} 取 ${jaName(taken)} GIH${fmt1(gih(taken) * 100)} / ${reasons.join("、")}`,
      });
    }
  }

  flagged.sort((a, b) => b.diff - a.diff);
  const flags = flagged.slice(0, 8);
  const scenes = new Set(passedOwnRemoval.map((x) => x.label)).size;

  const advice: string[] = [];
  if (total === 0) {
    advice.push(
      "ピックログを照合できませんでした。",
    );
  } else {
    advice.push(
      `パック内GIH1位を${packTop}/${comparable}回、自色（${pair || "色不明"}）内1位を${inColorTop}/${inColorComparable}回取っています（全${total}ピック中、比較可能${comparable}・自色内比較可能${inColorComparable}）。`,
    );
    const removalHead = `自色除去（環境平均GIH${fmt1(formatMeanGih * 100)}%以上）は${removalOfferScenes}場面で提示され、取ったのは${removalTakenScenes}場面、流したのは${scenes}場面です。`;
    if (deckRemovalShort && scenes >= 4) {
      advice.push(`${removalHead}提示はあったのに取る機会を複数逃しています。次回は自色除去の優先度を上げてください。`);
    } else if (deckRemovalShort && removalOfferScenes - removalTakenScenes <= 2) {
      advice.push(
        `${removalHead}デッキの除去不足は、除去を流し続けたというより提示自体が少なかった可能性が高いです。`,
      );
    } else if (deckRemovalShort && scenes >= 2) {
      advice.push(`${removalHead}提示の少なさと、流した判断の両方が除去不足に効いています。`);
    } else {
      advice.push(removalHead);
    }
    for (const f of flags) {
      const passedInfo = PRE.cards[f.passed];
      const isRemoval = passedInfo?.roles.some((r) => REMOVAL_ROLES.has(r)) ?? false;
      if (isRemoval) {
        advice.push(
          `${f.label}: 除去（${jaName(f.passed)} ${fmt1(f.passedGih * 100)}）を流して${jaName(f.taken)}（${fmt1(f.takenGih * 100)}）を取っています（差${fmt1(f.diff * 100)}pp）。`,
        );
      } else {
        advice.push(
          `${f.label}: 流した最上位（${jaName(f.passed)} ${fmt1(f.passedGih * 100)}）より${fmt1(f.diff * 100)}pp低い${jaName(f.taken)}（${fmt1(f.takenGih * 100)}）を取っています。`,
        );
      }
    }
    if (!flags.length) {
      advice.push("旗立ったピックはありません（流した除去+3pp／流した最上位+5ppの基準）。");
    }
  }

  return {
    total,
    comparable,
    packTop,
    inColorTop,
    inColorComparable,
    flags,
    passedOwnRemoval,
    passedOwnRemovalScenes: scenes,
    removalOfferScenes,
    removalTakenScenes,
    advice,
  };
}

function fmtDiff(val: number, median: number | undefined): string {
  if (median === undefined) return String(val);
  const d = val - median;
  return `${val}（トロフィー中央値 ${median}、差 ${d >= 0 ? "+" : ""}${d.toFixed(1)}）`;
}

export function buildPacket(a: Analysis): string {
  const tmpl = a.template;
  const L: string[] = [];
  L.push(`# 判定パケット ${a.displayPair} ${a.record}`.trim());
  L.push(
    a.statsSourceLine
      ? `${a.statsSourceLine} / ${a.pair}勝率${fmt1((a.archetypeWr ?? 0) * 100)}% / トロフィー${tmpl?.n ?? "?"}デッキ比較（トロフィー中央値・役割・日本語名は静的事前計算 ${PRE.dataset} カタログ${PRE.catalog}）`
      : `データ: ${PRE.dataset} カタログ${PRE.catalog} / ${a.pair}勝率${fmt1((a.archetypeWr ?? 0) * 100)}% / トロフィー${tmpl?.n ?? "?"}デッキ比較`,
  );
  if (a.statsFallbackNote) L.push(a.statsFallbackNote);
  L.push(...a.envLines);
  const landStr = Object.entries(a.landNames)
    .map(([k, v]) => `'${k}': ${v}`)
    .join(", ");
  L.push(
    `呪文${a.spells} 土地${a.lands}{${landStr}} カーブ` +
      a.curve.map(([k, v]) => `${k}:${v}`).join(","),
  );
  const sourceStr = MANA_COLORS.filter(
    (c) => (a.manaSources[c] ?? 0) > 0 || (a.manaPips[c] ?? 0) > 0,
  )
    .map((c) => `${c}源${a.manaSources[c] ?? 0}/ピップ${fmt1(a.manaPips[c] ?? 0)}`)
    .join(" ");
  const altStr = manaAltStr(a.manaAltPips);
  L.push(
    `マナ源（土地のproduced_mana込み） ${sourceStr || "なし"}` +
      (altStr ? ` 代替ピップ（どちらかの色/ライフ/汎用で支払可） ${altStr}` : ""),
  );
  L.push(`クリーチャー ${fmtDiff(a.creatures, tmpl?.creatures)}`);
  L.push(`除去(条件付き・バイト含む) ${fmtDiff(a.removal, tmpl?.removal)}`);
  L.push(`非クリーチャー除去：${a.noncreatureRemoval}枚（除去枚数には含めない）`);
  L.push(`トリック ${fmtDiff(a.tricks, tmpl?.tricks)}`);
  L.push(`自クリーチャー依存呪文 ${fmtDiff(a.dependent, tmpl?.dependent)}`);
  L.push(`2マナ生物 ${fmtDiff(a.twoDrop, tmpl?.two_drop_creatures)}`);
  L.push(
    `序盤生物(3マナ以下) ${fmtDiff(a.earlyCreatures, tmpl?.early_creatures)} / 回避能力 ${fmtDiff(a.evasion, tmpl?.evasion)} / パワー3以上の序盤生物 ${fmtDiff(a.earlyPowerGe3, tmpl?.early_power_ge3)}`,
  );
  L.push(
    a.pOpen === null
      ? `初手に2マナ生物がある確率 照合不可のため算出不可（未照合${a.missingCount}枚、照合済み${a.deckSize}枚／宣言${a.declaredSize}枚。指標は部分値）`
      : `初手に2マナ生物がある確率 ${fmt1(a.pOpen * 100)}%`,
  );
  L.push(
    `平均GIH ${fmt1(a.avgGih * 100)}%（環境${fmt1(a.formatMeanGih * 100)}% / トロフィー中央値 ${fmt1((tmpl?.avg_gih ?? 0) * 100)}%）`,
  );
  L.push("シナジー: " + a.synergy.map(([k, v]) => `${k} ${v}`).join("、"));
  L.push(
    `サインポスト: [${a.signposts.map((s) => `'${s}'`).join(", ")}]（保有: [${a.haveSignposts.map((s) => `'${s}'`).join(", ")}]）`,
  );
  L.push("フラグ: " + (a.flags.length ? a.flags.join(" / ") : "なし"));
  L.push(
    `## カード（GIH昇順） 日本語名(英語名)|cost|GIH(n=母数)|${a.pair}GIH（色別・デッキ分析用）|採用率|IIH|tags`,
  );
  // GIHは母数と出典を併記する。取得値の母数（PremierDraft全期間）と
  // 静的値の母数（公開データセット、カタログ時点）は母集団が異なるため、
  // 静的値には「静的」を付け、母数が取れない場合は「n=不明」と明示する。
  const gihStr = (info: CardInfo) =>
    `${fmt1(info.gih * 100)}(n=${info.gih_n !== null && info.gih_n !== undefined && info.gih_n > 0 ? info.gih_n : "不明"}${info.gih_source === "static" ? "・静的" : ""})`;
  const rowLine = (row: CardRow, withTags: boolean) => {
    // 色別GIHが静的値のカードは「静的」を付け、全体GIHの出典と混同しない。
    const ag =
      row.archGih !== null
        ? `${fmt1(row.archGih * 100)}${row.archGihSource === "static" ? "(静的)" : ""}`
        : "-";
    const iih = `${row.info.iih >= 0 ? "+" : ""}${fmt1(row.info.iih)}`;
    const base = `${row.count}x ${dispName(row.name)}|${row.info.cost}|${gihStr(row.info)}|${ag}|${fmt0(row.inclusion * 100)}%|${iih}`;
    return withTags ? `${base}|${[...row.info.roles, ...row.info.synergy].join("+")}` : base;
  };
  const rowLines = a.rows.map((row) => rowLine(row, true));
  const rowLinesNoTags = a.rows.map((row) => rowLine(row, false));
  const stapleLines = a.staples.map(
    (s) => `${dispName(s.name)}|${s.info.cost}|採用率${fmt0(s.rate * 100)}%|${s.info.roles.join("+")}`,
  );
  const sideLines = a.sideCandidates.map(
    (row) =>
      `${row.count}x ${dispName(row.name)}|${row.info.cost}|${gihStr(row.info)}|${row.info.roles.join("+")}`,
  );
  const splashLines = a.splashCandidates.map(
    (row) =>
      `${row.count}x ${dispName(row.name)}|${row.info.cost}|${gihStr(row.info)}|${row.info.roles.join("+")}`,
  );
  // ピックセクション: 集計行（見出し・集計・除去場面）＋旗最大8行（機械判定の一次選別）。
  // 文字数削減では旗行を先に落とせるよう、集計行と旗行を分けて持つ。
  const pickHead: string[] = [];
  const pickFlagLines: string[] = [];
  let pickRemovalLineShort = "";
  if (a.pick && a.pick.total > 0) {
    const pk = a.pick;
    pickHead.push("## ピック考慮（機械判定・一次選別）");
    pickHead.push(
      `パック内GIH1位 ${pk.packTop}/${pk.comparable}、自色（${a.pair}）内1位 ${pk.inColorTop}/${pk.inColorComparable}（全${pk.total}ピック中、比較可能${pk.comparable}・自色内比較可能${pk.inColorComparable}）`,
    );
    pickRemovalLineShort = `自色除去（環境平均GIH${fmt1(a.formatMeanGih * 100)}%以上）の提示 ${pk.removalOfferScenes}場面（取った${pk.removalTakenScenes}・流した${pk.passedOwnRemovalScenes}）`;
    pickHead.push(
      pickRemovalLineShort +
        (pk.passedOwnRemoval.length
          ? `: ${pk.passedOwnRemoval.map((x) => `${x.label} ${jaName(x.name)}${fmt1(x.gih * 100)}`).join("、")}`
          : ""),
    );
    for (const f of pk.flags) pickFlagLines.push(f.line);
    if (!pk.flags.length) pickFlagLines.push("旗立てなし");
  }
  const premiumLines = a.premiumRemoval.map(
    ({ color, items }) =>
      `${color}: ` + items.map((x) => `${jaName(x.name)} ${fmt1(x.gih * 100)}`).join(", "),
  );

  // 全体5,000文字以内を保証する（Issue #5。当初3,500文字だったが、組み直し案・スプラッシュ判断の材料が省略されていたため2026-12-24に引き上げ）。
  // 超過時は補助情報から段階的に削る: 環境除去→サイドボード候補→スプラッシュ候補→
  // トロフィー定番→ピック旗→除去場面の列挙→カード行のtags→カード行→デッキ使用節。
  // 削り切っても超える場合は、省略マーカー付きで末尾を切り詰める。
  const LIMIT = 5000;
  const side = [...sideLines];
  const splash = [...splashLines];
  const staples = [...stapleLines];
  const premium = [...premiumLines];
  const deckLines = [...a.deckSection];
  const pickFlags = [...pickFlagLines];
  const rows = [...rowLines];
  let rowsNoTags = false;
  let removalListShortened = false;
  const trimmed = {
    premium: 0,
    side: 0,
    splash: 0,
    staples: 0,
    pickFlags: 0,
    rows: 0,
    deck: 0,
  };
  const omissionNote = () => {
    const parts: string[] = [];
    if (trimmed.premium) parts.push(`環境除去${trimmed.premium}行`);
    if (trimmed.side) parts.push(`サイドボード候補${trimmed.side}行`);
    if (trimmed.splash) parts.push(`スプラッシュ候補${trimmed.splash}行`);
    if (trimmed.staples) parts.push(`トロフィー定番${trimmed.staples}行`);
    if (trimmed.pickFlags) parts.push(`ピック旗${trimmed.pickFlags}行`);
    if (removalListShortened) parts.push("流した除去の列挙");
    if (rowsNoTags) parts.push("カード行のtags");
    if (trimmed.rows) parts.push(`カード行${trimmed.rows}行`);
    if (trimmed.deck) parts.push(`デッキ使用${trimmed.deck}行`);
    return parts.length ? `（文字数上限のため省略: ${parts.join("、")}）` : "";
  };
  const assemble = () => {
    const pickSection = [...pickHead];
    if (removalListShortened && pickSection.length > 2) {
      pickSection[2] = pickRemovalLineShort;
    }
    const note = omissionNote();
    return [
      ...L,
      ...rows,
      ...(stapleLines.length && (staples.length || !trimmed.staples)
        ? ["## トロフィー定番・未保有（採用率40%以上）", ...staples]
        : []),
      ...(side.length || !trimmed.side ? ["## サイドボード候補（同色、GIH降順 上位6）", ...side] : []),
      "## スプラッシュ候補（他色の除去のみ）",
      ...splash,
      ...(a.deckSection.length ? ["## デッキ使用", ...deckLines] : []),
      ...pickSection,
      ...pickFlags,
      ...(premium.length || !trimmed.premium ? ["## 環境の除去（自色の上位）", ...premium] : []),
      ...(note ? [note] : []),
    ].join("\n");
  };
  let packet = assemble();
  const trimStage = (canTrim: () => boolean, trimOne: () => void) => {
    while (packet.length > LIMIT && canTrim()) {
      trimOne();
      packet = assemble();
    }
  };
  trimStage(
    () => premium.length > 0,
    () => {
      premium.pop();
      trimmed.premium += 1;
    },
  );
  trimStage(
    () => side.length > 0,
    () => {
      side.pop();
      trimmed.side += 1;
    },
  );
  trimStage(
    () => splash.length > 0,
    () => {
      splash.pop();
      trimmed.splash += 1;
    },
  );
  trimStage(
    () => staples.length > 0,
    () => {
      staples.pop();
      trimmed.staples += 1;
    },
  );
  trimStage(
    () => pickFlags.length > 0,
    () => {
      pickFlags.pop();
      trimmed.pickFlags += 1;
    },
  );
  trimStage(
    () => !removalListShortened && pickHead.length > 2,
    () => {
      removalListShortened = true;
    },
  );
  trimStage(
    () => !rowsNoTags && rows.length > 0,
    () => {
      rowsNoTags = true;
      for (let i = 0; i < rows.length; i++) rows[i] = rowLinesNoTags[i] ?? rows[i] ?? "";
    },
  );
  trimStage(
    () => rows.length > 0,
    () => {
      rows.pop();
      trimmed.rows += 1;
    },
  );
  trimStage(
    () => deckLines.length > 0,
    () => {
      deckLines.pop();
      trimmed.deck += 1;
    },
  );
  if (packet.length > LIMIT) {
    // 最終保証: 省略マーカー分を確保し、行単位で末尾から落とす。
    // 1行自体が上限を超える場合は文字単位で切る。
    const marker = "（文字数上限のため以下を省略）";
    let body = packet;
    while (body.length + 1 + marker.length > LIMIT) {
      const idx = body.lastIndexOf("\n");
      if (idx < 0) break;
      body = body.slice(0, idx);
    }
    if (body.length + 1 + marker.length > LIMIT) {
      body = body.slice(0, Math.max(0, LIMIT - marker.length - 1));
    }
    packet = body ? `${body}\n${marker}` : marker;
  }
  return packet;
}

// ---- 非同期リクエストの最新性ガード ----
// 判定リクエストの完了順序が前後しても、古い対象（別デッキ・別ドラフト）の
// 結果が現在の画面を上書きしないための仕組み。リクエスト開始時に通し番号を
// 採番し、完了時に「現在の通し番号と一致する場合だけ」画面へ反映する。
// 対象の切り替え時は invalidate() で進行中リクエストを無効化する。
export interface LatestRequestGuard {
  begin: () => number;
  invalidate: () => void;
  isCurrent: (seq: number) => boolean;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let seq = 0;
  return {
    begin: () => ++seq,
    invalidate: () => {
      seq += 1;
    },
    isCurrent: (s: number) => s === seq,
  };
}

// 保存済み判定パケットから出典行（データ行）を取り出す。履歴で
// 「判定時点の統計」を表示するために使う。パケット未保存なら空文字。
export function packetSourceLine(packet: string): string {
  if (!packet) return "";
  const line = packet.split("\n").find((l) => l.startsWith("データ:"));
  return line ?? "";
}
