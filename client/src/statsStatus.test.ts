import { describe, expect, test } from "bun:test";
import {
  cooldownLine,
  formatJstDateTime,
  itemLine,
  summarizeStats,
  type StatsStatusLike,
} from "./statsStatus";

function status(partial: Partial<StatsStatusLike>): StatsStatusLike {
  return {
    items: [],
    fetching: false,
    canFetch: true,
    nextAvailableAt: "",
    lastAttemptAt: "",
    ...partial,
  };
}

const ok = (key: string, fetchedAt: string) => ({
  key,
  label: key,
  state: "ok",
  fetchedAt,
  attemptedAt: fetchedAt,
  error: "",
});

describe("formatJstDateTime", () => {
  test("UTCをJSTに変換する", () => {
    expect(formatJstDateTime("2026-12-23T20:46:58.943Z")).toBe("2026-12-24 05:46");
  });
  test("空・不正は空文字", () => {
    expect(formatJstDateTime("")).toBe("");
    expect(formatJstDateTime("not-a-date")).toBe("");
  });
});

describe("summarizeStats", () => {
  test("全項目取得済み: 最古の取得日時と出典行", () => {
    const s = summarizeStats(
      status({ items: [ok("a", "2026-12-23T20:48:21Z"), ok("b", "2026-12-23T20:46:58Z")] }),
    );
    expect(s.headline).toBe("全2項目取得済み");
    expect(s.oldestFetchedAt).toBe("2026-12-23T20:46:58Z");
    expect(s.sourceLine).toBe("データ: 17Lands（2026-12-24取得）");
    expect(s.unfetched).toHaveLength(0);
    expect(s.failed).toHaveLength(0);
  });

  test("未取得項目があると最古日時は空で見出しに未取得数", () => {
    const s = summarizeStats(
      status({
        items: [
          ok("a", "2026-12-23T20:46:58Z"),
          { key: "b", label: "b", state: "unfetched", fetchedAt: "", attemptedAt: "", error: "" },
        ],
      }),
    );
    expect(s.headline).toBe("未取得1項目");
    expect(s.oldestFetchedAt).toBe("");
    expect(s.unfetched).toHaveLength(1);
    // 一部未取得では単一日付で代表させない
    expect(s.sourceLine).toBe("データ: 17Lands（一部未取得・取得日は項目ごとに表示）");
  });

  test("全項目未取得", () => {
    const s = summarizeStats(
      status({
        items: [
          { key: "a", label: "a", state: "unfetched", fetchedAt: "", attemptedAt: "", error: "" },
        ],
      }),
    );
    expect(s.headline).toBe("17Lands統計は未取得です");
    expect(s.sourceLine).toBe("データ: 17Lands（未取得）");
  });

  test("失敗項目は前回保持として数える", () => {
    const s = summarizeStats(
      status({
        items: [
          ok("a", "2026-12-23T20:46:58Z"),
          {
            key: "b",
            label: "b",
            state: "error",
            fetchedAt: "2026-12-22T20:46:58Z",
            attemptedAt: "2026-12-23T20:47:58Z",
            error: "HTTP 500",
          },
        ],
      }),
    );
    expect(s.headline).toBe("失敗1項目（前回データ保持1項目）");
    expect(s.failed).toHaveLength(1);
    expect(s.failedWithCache).toHaveLength(1);
    expect(s.failedWithoutCache).toHaveLength(0);
    expect(s.unfetched).toHaveLength(0);
    expect(s.oldestFetchedAt).toBe("2026-12-22T20:46:58Z");
    // 失敗がある場合は単一日付で代表させない
    expect(s.sourceLine).toBe("データ: 17Lands（一部取得失敗・取得日は項目ごとに表示）");
  });

  test("全項目が初回取得失敗: 未取得とは表示しない", () => {
    const s = summarizeStats(
      status({
        items: [
          { key: "a", label: "a", state: "error", fetchedAt: "", attemptedAt: "2026-12-23T20:46:58Z", error: "HTTP 403" },
          { key: "b", label: "b", state: "error", fetchedAt: "", attemptedAt: "2026-12-23T20:46:58Z", error: "HTTP 403" },
        ],
      }),
    );
    expect(s.headline).toBe("17Lands統計の取得に失敗しました（保持データなし）");
    expect(s.unfetched).toHaveLength(0);
    expect(s.failed).toHaveLength(2);
    expect(s.failedWithoutCache).toHaveLength(2);
    expect(s.sourceLine).toBe("データ: 17Lands（取得失敗・保持データなし）");
  });

  test("一部初回失敗+一部取得済み: 失敗を優先し保持データなしを区別", () => {
    const s = summarizeStats(
      status({
        items: [
          ok("a", "2026-12-23T20:46:58Z"),
          { key: "b", label: "b", state: "error", fetchedAt: "", attemptedAt: "2026-12-23T20:47:58Z", error: "HTTP 500" },
          { key: "c", label: "c", state: "unfetched", fetchedAt: "", attemptedAt: "", error: "" },
        ],
      }),
    );
    expect(s.headline).toBe("失敗1項目（保持データなし1項目）／未取得1項目");
    expect(s.failedWithoutCache).toHaveLength(1);
    expect(s.unfetched).toHaveLength(1);
    expect(s.sourceLine).toBe("データ: 17Lands（一部取得失敗・未取得、取得日は項目ごとに表示）");
  });

  test("前回キャッシュありで再取得失敗と初回失敗が混在", () => {
    const s = summarizeStats(
      status({
        items: [
          { key: "a", label: "a", state: "error", fetchedAt: "2026-12-22T20:46:58Z", attemptedAt: "2026-12-23T20:46:58Z", error: "HTTP 500" },
          { key: "b", label: "b", state: "error", fetchedAt: "", attemptedAt: "2026-12-23T20:47:58Z", error: "HTTP 500" },
        ],
      }),
    );
    expect(s.headline).toBe("失敗2項目（保持データなし1項目・前回データ保持1項目）");
    expect(s.failedWithCache).toHaveLength(1);
    expect(s.failedWithoutCache).toHaveLength(1);
    expect(s.oldestFetchedAt).toBe("");
  });

  test("保持データゼロで初回取得失敗と未取得が混在: 出典行に両方表示", () => {
    const s = summarizeStats(
      status({
        items: [
          { key: "a", label: "a", state: "error", fetchedAt: "", attemptedAt: "2026-12-23T20:46:58Z", error: "HTTP 403" },
          { key: "b", label: "b", state: "unfetched", fetchedAt: "", attemptedAt: "", error: "" },
        ],
      }),
    );
    expect(s.headline).toBe("失敗1項目（保持データなし1項目）／未取得1項目");
    expect(s.failedWithoutCache).toHaveLength(1);
    expect(s.unfetched).toHaveLength(1);
    expect(s.sourceLine).toBe("データ: 17Lands（一部取得失敗・未取得、取得日は項目ごとに表示）");
  });

  test("取得中は見出しが取得中", () => {
    const s = summarizeStats(status({ items: [ok("a", "2026-12-23T20:46:58Z")], fetching: true }));
    expect(s.headline).toBe("取得中です");
  });
});

describe("cooldownLine", () => {
  test("取得可能なら空", () => {
    expect(cooldownLine(status({ canFetch: true }), new Date("2026-12-24T00:00:00Z"))).toBe("");
  });
  test("残り時間と次回時刻を表示", () => {
    const line = cooldownLine(
      status({ canFetch: false, nextAvailableAt: "2026-12-24T20:46:57Z" }),
      new Date("2026-12-24T00:46:57Z"),
    );
    expect(line).toContain("2026-12-25 05:46 JST");
    expect(line).toContain("あと約20時間");
  });
  test("1時間未満は分表示", () => {
    const line = cooldownLine(
      status({ canFetch: false, nextAvailableAt: "2026-12-24T00:30:00Z" }),
      new Date("2026-12-24T00:00:00Z"),
    );
    expect(line).toContain("あと約30分");
  });
});

describe("itemLine", () => {
  test("正常項目", () => {
    expect(itemLine(ok("カード評価（RG）", "2026-12-23T20:47:26Z"))).toBe(
      "カード評価（RG）: 2026-12-24 05:47 JST",
    );
  });
  test("失敗項目は前回日時とエラー", () => {
    const line = itemLine({
      key: "b",
      label: "環境速度",
      state: "error",
      fetchedAt: "2026-12-22T20:48:21Z",
      attemptedAt: "2026-12-23T20:48:21Z",
      error: "HTTP 403",
    });
    expect(line).toContain("前回 2026-12-23 05:48 JST");
    expect(line).toContain("HTTP 403");
  });
  test("初回取得失敗項目は未取得と言わない", () => {
    const line = itemLine({
      key: "b",
      label: "環境速度",
      state: "error",
      fetchedAt: "",
      attemptedAt: "2026-12-23T20:48:21Z",
      error: "HTTP 403",
    });
    expect(line).toBe("環境速度: 取得失敗（保持データなし: HTTP 403）");
  });
  test("未取得項目", () => {
    expect(
      itemLine({ key: "b", label: "環境速度", state: "unfetched", fetchedAt: "", attemptedAt: "", error: "" }),
    ).toBe("環境速度: 未取得");
  });
});
