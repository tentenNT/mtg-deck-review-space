// 17Lands統計キャッシュの状態表示の整形ロジック（純粋関数）。
// サーバーの getStatsStatus 応答を表示用に要約する。取得そのものは
// サーバー側のクールダウン24時間と単一実行で守られており、ここでは
// 表示だけを担う。

export type StatsItemStatusLike = {
  key: string;
  label: string;
  state: string; // 'ok' | 'error' | 'unfetched'
  fetchedAt: string; // ISO文字列。未取得は ''
  attemptedAt: string;
  error: string;
};

export type StatsStatusLike = {
  items: StatsItemStatusLike[];
  fetching: boolean;
  canFetch: boolean;
  nextAvailableAt: string; // ISO文字列。取得可能なら ''
  lastAttemptAt: string;
};

// ISO文字列をJSTの「2026-12-24 05:46」形式にする。不正・空は ''。
export function formatJstDateTime(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

// ISO文字列をJSTの日付「2026-12-24」にする。不正・空は ''。
export function formatJstDate(iso: string): string {
  const s = formatJstDateTime(iso);
  return s ? s.slice(0, 10) : "";
}

export type StatsSummary = {
  // 全項目のうち最も古い取得日時（全体の鮮度）。未取得項目があれば ''
  oldestFetchedAt: string;
  // 出典表示。例: データ: 17Lands（2026-12-24取得）
  sourceLine: string;
  unfetched: StatsItemStatusLike[];
  failed: StatsItemStatusLike[];
  okCount: number;
  totalCount: number;
  // 1行要約。例: 全13項目取得済み / 未取得3項目 / 失敗2項目（前回データを保持）
  headline: string;
};

export function summarizeStats(status: StatsStatusLike): StatsSummary {
  const unfetched = status.items.filter((i) => i.state === "unfetched" || !i.fetchedAt);
  const failed = status.items.filter((i) => i.state === "error");
  const okCount = status.items.filter((i) => i.state === "ok").length;
  const fetchedAts = status.items.map((i) => i.fetchedAt).filter(Boolean).sort();
  const oldestFetchedAt = unfetched.length === 0 && fetchedAts.length > 0 ? (fetchedAts[0] ?? "") : "";
  const sourceDate = formatJstDate(oldestFetchedAt || fetchedAts[fetchedAts.length - 1] || "");
  const sourceLine = sourceDate ? `データ: 17Lands（${sourceDate}取得）` : "データ: 17Lands（未取得）";

  let headline: string;
  if (status.fetching) {
    headline = "取得中です";
  } else if (unfetched.length === status.items.length) {
    headline = "17Lands統計は未取得です";
  } else if (failed.length > 0) {
    headline = `失敗${failed.length}項目（前回データを保持）`;
  } else if (unfetched.length > 0) {
    headline = `未取得${unfetched.length}項目`;
  } else {
    headline = `全${status.items.length}項目取得済み`;
  }

  return {
    oldestFetchedAt,
    sourceLine,
    unfetched,
    failed,
    okCount,
    totalCount: status.items.length,
    headline,
  };
}

// クールダウン残りの表示。取得可能なら ''。
export function cooldownLine(status: StatsStatusLike, now: Date): string {
  if (status.canFetch || !status.nextAvailableAt) return "";
  const next = new Date(status.nextAvailableAt);
  if (Number.isNaN(next.getTime())) return "";
  const remainMs = next.getTime() - now.getTime();
  if (remainMs <= 0) return "";
  const totalMinutes = Math.ceil(remainMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const remain = hours > 0 ? `あと約${hours}時間${minutes > 0 ? `${minutes}分` : ""}` : `あと約${minutes}分`;
  return `次回取得可能: ${formatJstDateTime(status.nextAvailableAt)} JST（${remain}）`;
}

// 項目1行の表示。例: カード評価（RG）: 2026-12-24 05:47 JST
// 失敗時は前回取得日時とエラーを併記する。
export function itemLine(item: StatsItemStatusLike): string {
  if (item.state === "unfetched" || !item.fetchedAt) {
    return item.state === "error"
      ? `${item.label}: 未取得（前回失敗: ${item.error || "不明なエラー"}）`
      : `${item.label}: 未取得`;
  }
  const when = `${formatJstDateTime(item.fetchedAt)} JST`;
  if (item.state === "error") {
    return `${item.label}: 前回 ${when}（最新取得に失敗: ${item.error || "不明なエラー"}）`;
  }
  return `${item.label}: ${when}`;
}
