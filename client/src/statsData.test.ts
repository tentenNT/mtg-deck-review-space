// Issue #30 第3単位: 統計オーバーレイの整形・差し替え・環境プロファイル。
import { describe, expect, test } from "bun:test";
import { analyze, analyzePicks, buildPacket, packetSourceLine } from "./analysis";
import {
  buildStatsOverlay,
  environmentLines,
  iihToPp,
  isStatsStale,
  mockJudgeStatsState,
  type StatsDataLike,
} from "./statsData";

const PAIRS = ["WU", "UB", "BR", "RG", "WG", "WB", "UR", "BG", "WR", "UG"];
const FETCHED = "2026-12-23T20:47:00.000Z"; // JST 2026-12-24 05:47

function cardRow(name: string, gih: number | null, extra: Record<string, number | null> = {}) {
  return {
    name,
    gih,
    gihN: 10000,
    neverGih: gih !== null ? gih - 0.012 : null,
    iih: 0.012,
    oh: 0.56,
    gd: 0.57,
    alsa: 3.5,
    ata: 4.5,
    ...extra,
  };
}

function fixture(overrides: Partial<Record<string, object>> = {}): StatsDataLike {
  const items = [
    {
      key: "card_all",
      state: "ok",
      fetchedAt: FETCHED,
      error: "",
      cards: [
        cardRow("Munitions Enthusiast", 0.6),
        cardRow("Common Goal", 0.62),
        cardRow("Dathon and Picard at El-Adrel", null),
      ],
      colorRows: null,
      speedRows: null,
    },
    ...PAIRS.map((pair) => ({
      key: `card_${pair}`,
      state: "ok",
      fetchedAt: FETCHED,
      error: "",
      cards: [cardRow("Munitions Enthusiast", pair === "RG" ? 0.65 : 0.55)],
      colorRows: null,
      speedRows: null,
    })),
    {
      key: "color_ratings",
      state: "ok",
      fetchedAt: FETCHED,
      error: "",
      cards: null,
      colorRows: [
        { shortName: "", isSummary: true, wins: 267341, games: 485481 },
        ...PAIRS.map((pair, i) => ({
          shortName: pair,
          isSummary: false,
          wins: 500 + i * 10,
          games: 1000,
        })),
        { shortName: "RG+", isSummary: false, wins: 60, games: 100 },
      ],
      speedRows: null,
    },
    {
      key: "play_draw",
      state: "ok",
      fetchedAt: FETCHED,
      error: "",
      cards: null,
      colorRows: null,
      speedRows: [
        {
          expansion: "TRK",
          avgTurns: 8.6,
          sampleSize: 485481,
          turns: { "5": 10, "7": 20, "9": 40, "11": 20, "13": 10 },
        },
        { expansion: "AAA", avgTurns: 8.4, sampleSize: 50000, turns: {} },
        { expansion: "BBB", avgTurns: 9.0, sampleSize: 50000, turns: {} },
        { expansion: "CCC", avgTurns: 9.4, sampleSize: 50000, turns: {} },
        { expansion: "DDD", avgTurns: 7.0, sampleSize: 100, turns: {} },
      ],
    },
  ];
  return {
    items: items.map((i) => ({ ...i, ...(overrides[i.key] ?? {}) })),
  } as StatsDataLike;
}

describe("buildStatsOverlay", () => {
  test("アーキタイプ表は2色10件を勝率降順にし、summary・スプラッシュ行を含めない", () => {
    const overlay = buildStatsOverlay(fixture());
    expect(overlay.archetypes).toHaveLength(10);
    expect(overlay.archetypes?.[0]?.pair).toBe("UG");
    expect(overlay.archetypes?.at(-1)?.pair).toBe("WU");
    expect(overlay.fallbackKeys).toEqual([]);
    expect(overlay.sourceLine).toBe("データ: 17Lands（2026-12-24取得）");
  });

  test("環境速度: 分布割合と全セット基準（母数1万未満を除外）", () => {
    const overlay = buildStatsOverlay(fixture());
    expect(overlay.speed?.avgTurns).toBe(8.6);
    expect(overlay.speed?.earlyShare).toBeCloseTo(0.3);
    expect(overlay.speed?.lateShare).toBeCloseTo(0.3);
    expect(overlay.speed?.benchmarkCount).toBe(4);
    expect(overlay.speed?.benchmarkMin).toBe(8.4);
    expect(overlay.speed?.benchmarkMax).toBe(9.4);
    expect(overlay.speed?.benchmarkMedian).toBeCloseTo(8.8);
    expect(overlay.speed?.slowerShare).toBeCloseTo(0.5);
  });

  test("環境平均GIHは母数加重で、nullのカードは除く", () => {
    const overlay = buildStatsOverlay(fixture());
    expect(overlay.formatMeanGih).toBeCloseTo(0.61);
  });

  test("欠落項目はフォールバックとして数え、出典行を単一日付で代表させない", () => {
    const overlay = buildStatsOverlay(
      fixture({ play_draw: { state: "unfetched", fetchedAt: "", speedRows: null } }),
    );
    expect(overlay.speed).toBeNull();
    expect(overlay.fallbackKeys).toEqual(["play_draw"]);
    expect(overlay.sourceLine).toContain("一部未取得");
  });

  test("全項目未取得なら差し替えなしで出典行は未取得", () => {
    const data = fixture();
    for (const item of data.items) {
      item.state = "unfetched";
      item.fetchedAt = "";
      item.cards = null;
      item.colorRows = null;
      item.speedRows = null;
    }
    const overlay = buildStatsOverlay(data);
    expect(overlay.cardAll).toBeNull();
    expect(overlay.archetypes).toBeNull();
    expect(overlay.fallbackKeys).toHaveLength(13);
    expect(overlay.sourceLine).toBe("データ: 17Lands（未取得）");
  });

  test("iihToPp: GIH-NGIHから算出し、無ければ単位を判別する", () => {
    const base = cardRow("X", 0.6);
    expect(iihToPp(base)).toBeCloseTo(1.2);
    expect(iihToPp({ ...base, neverGih: null, iih: 0.012 })).toBeCloseTo(1.2);
    expect(iihToPp({ ...base, neverGih: null, iih: -0.7 })).toBe(-0.7);
    expect(iihToPp({ ...base, neverGih: null, iih: null })).toBeNull();
  });
});

describe("environmentLines", () => {
  test("自デッキの位置・自己選択バイアス注記・速度の基準を含む", () => {
    const lines = environmentLines(buildStatsOverlay(fixture()), "RG");
    const text = lines.join("\n");
    expect(text).toContain("RG★");
    expect(text).toContain("10中7位");
    expect(text).toContain("自己選択バイアス");
    expect(text).toContain("平均8.6ターン");
    expect(text).toContain("7ターン以内に終わる試合30.0%");
    expect(text).toContain("中央値8.8");
  });
});

const DECK = `Deck
2 Munitions Enthusiast
1 Common Goal
1 Dathon and Picard at El-Adrel
9 Mountain
8 Forest
`;

describe("analyze: 統計オーバーレイの差し替え", () => {
  test("GIH・色別GIH・環境平均・アーキタイプ勝率が取得値になり、採用率は静的トロフィー採用率のまま", () => {
    const overlay = buildStatsOverlay(fixture());
    const a = analyze(DECK, "2勝3敗", "", [], overlay);
    const munitions = a.rows.find((r) => r.name === "Munitions Enthusiast");
    expect(munitions?.info.gih).toBe(0.6);
    expect(munitions?.archGih).toBe(0.65);
    // 採用率は取得値で差し替えず、静的事前計算のトロフィー採用率（RG）のまま。
    expect(munitions?.inclusion).toBe(0.297);
    expect(munitions?.info.iih).toBeCloseTo(1.2);
    expect(a.formatMeanGih).toBeCloseTo(0.61);
    expect(a.archetypeWr).toBeCloseTo(0.53);
    expect(a.statsSourceLine).toBe("データ: 17Lands（2026-12-24取得）");
    expect(a.envLines.length).toBeGreaterThan(0);
  });

  test("play_rate=1.0の取得値があっても定番・カード行の採用率は静的トロフィー採用率のまま（Issue #35）", () => {
    // 旧形式の応答に play_rate（%GP）が残っていても、採用率へ差し替えない。
    const data = fixture();
    for (const item of data.items) {
      for (const card of item.cards ?? []) {
        (card as Record<string, unknown>).playRate = 1.0;
      }
    }
    const overlay = buildStatsOverlay(data);
    const withStats = analyze(DECK, "2勝3敗", "", [], overlay);
    const without = analyze(DECK, "2勝3敗", "");
    const inclOf = (a: typeof withStats) =>
      Object.fromEntries(a.rows.map((r) => [r.name, r.inclusion]));
    expect(inclOf(withStats)).toEqual(inclOf(without));
    expect(withStats.staples.map((s) => [s.name, s.rate])).toEqual(
      without.staples.map((s) => [s.name, s.rate]),
    );
    expect(withStats.staples.length).toBeGreaterThan(0);
    for (const s of withStats.staples) expect(s.rate).toBeLessThan(1);
    const packet = buildPacket(withStats);
    expect(packet).toContain("トロフィー採用率");
    expect(packet).not.toContain("採用率100%");
  });

  test("GIHがnullのカードと対応付かないカードは静的値を残す", () => {
    const overlay = buildStatsOverlay(fixture());
    const withStats = analyze(DECK, "", "", [], overlay);
    const without = analyze(DECK, "", "");
    const dathon = (a: typeof withStats) =>
      a.rows.find((r) => r.name === "Dathon and Picard at El-Adrel")?.info.gih;
    expect(dathon(withStats)).toBe(dathon(without));
  });

  test("オーバーレイ無しでは従来どおり静的値で、環境プロファイルは出ない", () => {
    const a = analyze(DECK, "", "");
    expect(a.envLines).toEqual([]);
    expect(a.statsSourceLine).toBe("");
    expect(buildPacket(a)).not.toContain("環境プロファイル");
  });

  test("パケットに出典行・環境プロファイルが入り、上限内に収まる", () => {
    const overlay = buildStatsOverlay(fixture());
    const packet = buildPacket(analyze(DECK, "2勝3敗", "", [], overlay));
    expect(packet).toContain("データ: 17Lands（2026-12-24取得）");
    expect(packet).toContain("## 環境プロファイル（17Lands取得値）");
    expect(packet).toContain("RGGIH（色別・デッキ分析用）");
    expect(packet.length).toBeLessThanOrEqual(5000);
  });

  test("一部欠落時はフォールバック注記がパケットに入る", () => {
    const overlay = buildStatsOverlay(
      fixture({ play_draw: { state: "error", fetchedAt: "", speedRows: null, error: "HTTP 403" } }),
    );
    const packet = buildPacket(analyze(DECK, "", "", [], overlay));
    expect(packet).toContain("分析へ適用できなかった項目（play_draw）は静的事前計算");
    expect(packet).not.toContain("環境速度:");
  });

  test("ピック分析は全体GIHを使い、色別GIHを使わない", () => {
    const overlay = buildStatsOverlay(fixture());
    // Munitions Enthusiast: 全体0.60 / RG色別0.65。Common Goal全体0.62。
    // 全体GIHでは流したCommon Goalが上だが、色別GIHで見ると逆転する。
    const picklog = "P1P1 取: Munitions Enthusiast\n流: Common Goal";
    const pk = analyzePicks(picklog, "RG", false, overlay);
    expect(pk.packTop).toBe(0);
    expect(pk.comparable).toBe(1);
  });
});

describe("部分取得・フォールバックの正確な記録", () => {
  test("アーキタイプ勝率が9/10件なら環境表に使わず、静的代替を明示する", () => {
    const data = fixture();
    const color = data.items.find((i) => i.key === "color_ratings");
    if (color?.colorRows) {
      color.colorRows = color.colorRows.filter((r) => r.shortName !== "UG");
    }
    const overlay = buildStatsOverlay(data);
    expect(overlay.archetypes).toBeNull();
    // 取得自体は成功していても、適用できなければ fallback 側に入る。
    expect(overlay.appliedKeys).not.toContain("color_ratings");
    expect(overlay.fallbackKeys).toContain("color_ratings");
    expect(overlay.fallbackNotes.join(" ")).toContain("10件中9件");
    const packet = buildPacket(analyze(DECK, "2勝3敗", "", [], overlay));
    expect(packet).toContain("アーキタイプ別勝率は10件中9件のため環境表に使わず");
    expect(packet).toContain("静的事前計算のアーキタイプ勝率で代替");
    expect(packet).not.toContain("アーキタイプ別勝率（PremierDraft、勝率降順");
  });

  test("カード一部欠損: 静的値を使ったカード行に出典が付き、注記にも残る", () => {
    const overlay = buildStatsOverlay(fixture());
    const a = analyze(DECK, "", "", [], overlay);
    const dathon = a.rows.find((r) => r.name === "Dathon and Picard at El-Adrel");
    // GIHがnullのカードは静的値で、母数も静的母数（混ぜない）。
    expect(dathon?.info.gih_source).toBe("static");
    const munitions = a.rows.find((r) => r.name === "Munitions Enthusiast");
    expect(munitions?.info.gih_source).toBe("stats");
    expect(munitions?.info.gih_n).toBe(10000);
    const packet = buildPacket(a);
    expect(packet).toContain("60.0(n=10000)");
    expect(packet).toMatch(/\(n=\d+・静的\)/);
    expect(packet).toContain("カード評価の一部（デッキ内1種）は静的事前計算の数値");
  });

  test("母数が取れない取得値はn=不明と明示し、静的母数を付けない", () => {
    const data = fixture();
    const all = data.items.find((i) => i.key === "card_all");
    if (all?.cards) {
      all.cards = all.cards.map((c) =>
        c.name === "Munitions Enthusiast" ? { ...c, gihN: null } : c,
      );
    }
    const overlay = buildStatsOverlay(data);
    const a = analyze(DECK, "", "", [], overlay);
    const munitions = a.rows.find((r) => r.name === "Munitions Enthusiast");
    expect(munitions?.info.gih).toBe(0.6);
    expect(munitions?.info.gih_n).toBeNull();
    expect(buildPacket(a)).toContain("60.0(n=不明)");
  });

  test("統計の版判定: 更新前後・未取得との食い違いを検出する", () => {
    const before = buildStatsOverlay(fixture());
    const after = buildStatsOverlay(
      fixture({ card_all: { fetchedAt: "2026-12-24T20:47:00.000Z" } }),
    );
    expect(isStatsStale(before.stamp, before.stamp)).toBe(false);
    expect(isStatsStale(before.stamp, after.stamp)).toBe(true);
    expect(isStatsStale(null, after.stamp)).toBe(true);
    expect(isStatsStale(before.stamp, null)).toBe(true);
    expect(isStatsStale(null, null)).toBe(false);
  });

  test("packetSourceLine: 保存済みパケットから出典行を取り出す", () => {
    const overlay = buildStatsOverlay(fixture());
    const packet = buildPacket(analyze(DECK, "2勝3敗", "", [], overlay));
    expect(packetSourceLine(packet)).toContain("データ: 17Lands（2026-12-24取得）");
    expect(packetSourceLine("")).toBe("");
  });
  test("色別統計の一部カード欠損: 全体GIH取得値でも色別GIHの静的出典を識別する", () => {
    // fixtureの色別統計には Munitions Enthusiast しか無い。Common Goal は
    // 全体GIHが取得値（0.62）でも、RG色別GIHは静的値が残る。
    const overlay = buildStatsOverlay(fixture());
    const a = analyze(DECK, "", "", [], overlay);
    const munitions = a.rows.find((r) => r.name === "Munitions Enthusiast");
    expect(munitions?.info.gih_source).toBe("stats");
    expect(munitions?.archGih).toBe(0.65);
    expect(munitions?.archGihSource).toBe("stats");
    const common = a.rows.find((r) => r.name === "Common Goal");
    expect(common?.info.gih).toBe(0.62);
    expect(common?.info.gih_source).toBe("stats");
    expect(common?.archGih).not.toBeNull();
    expect(common?.archGihSource).toBe("static");
    expect(common?.info.arch_gih_source?.RG).toBe("static");
    const packet = buildPacket(a);
    // 取得値の色別GIHには表示が付かず、静的な色別GIHだけに「(静的)」が付く。
    expect(packet).toContain("|65.0|");
    expect(packet).toMatch(/\|\d+\.\d\(静的\)\|/);
    expect(packet).toContain("RGGIHの一部（デッキ内");
    expect(packet).toContain("色別統計に無いため静的事前計算の数値");
  });

  test("色別統計が一部ペアだけ差し替わる場合もペア単位で出典が分かれる", () => {
    const data = fixture();
    // RGの色別統計から Munitions Enthusiast を外し、他ペアは残す。
    const rg = data.items.find((i) => i.key === "card_RG");
    if (rg?.cards) rg.cards = [];
    const overlay = buildStatsOverlay(data);
    const a = analyze(DECK, "", "", [], overlay);
    const munitions = a.rows.find((r) => r.name === "Munitions Enthusiast");
    // 表示ペアRGは静的、他ペア（例WU）は取得値のまま。
    expect(munitions?.archGihSource).toBe("static");
    expect(munitions?.info.arch_gih_source?.WU).toBe("stats");
    expect(munitions?.info.arch_gih.WU).toBe(0.55);
  });

  test("モックタブの統計時点: 更新前は一致、更新後は不整合、再判定で一致に戻る", () => {
    const before = buildStatsOverlay(fixture());
    const after = buildStatsOverlay(
      fixture({ card_all: { fetchedAt: "2026-12-24T20:47:00.000Z" } }),
    );
    // 判定が無い間は分析のみ（不整合表示なし）。
    expect(mockJudgeStatsState(null, before.stamp, false)).toBe("no-judge");
    // 判定生成時点と現在の統計が同じなら一致。
    expect(mockJudgeStatsState(before.stamp, before.stamp, true)).toBe("matched");
    // 統計更新後は分析だけ新しく、判定は古い統計時点として不整合。
    expect(mockJudgeStatsState(before.stamp, after.stamp, true)).toBe("mismatched");
    // 現在の統計で再判定すれば判定の版が進み、一致に戻る。
    expect(mockJudgeStatsState(after.stamp, after.stamp, true)).toBe("matched");
    // 未取得（静的）で判定した後に統計を取得した場合も不整合として扱う。
    expect(mockJudgeStatsState(null, after.stamp, true)).toBe("mismatched");
  });
});
