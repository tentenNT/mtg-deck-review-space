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
  // 全項目に保持データがある場合の、最も古い取得日時（全体の鮮度）。
  // 保持データのない項目があれば ''
  oldestFetchedAt: string;
  // 出典表示。全項目が正常な場合のみ単一の取得日で代表させる。
  // 例: データ: 17Lands（2026-12-24取得）
  //     データ: 17Lands（一部取得失敗・取得日は項目ごとに表示）
  sourceLine: string;
  // 状態としての未取得（state === 'unfetched'）。取得失敗とは区別する
  unfetched: StatsItemStatusLike[];
  // 状態としての取得失敗（state === 'error'）
  failed: StatsItemStatusLike[];
  // 取得失敗のうち、保持データ（キャッシュ）がないもの（初回取得失敗）
  failedWithoutCache: StatsItemStatusLike[];
  // 取得失敗のうち、前回データを保持しているもの
  failedWithCache: StatsItemStatusLike[];
  okCount: number;
  totalCount: number;
  // 1行要約。失敗を未取得より優先して表示する。
  // 例: 全13項目取得済み / 未取得3項目 / 失敗2項目（保持データなし）
  headline: string;
};

export function summarizeStats(status: StatsStatusLike): StatsSummary {
  // 状態（unfetched / error / ok）と、保持データの有無（fetchedAt）は
  // 別属性として扱う。初回取得失敗は state='error' かつ fetchedAt='' で、
  // 「未取得」とは表示しない。
  const unfetched = status.items.filter((i) => i.state === "unfetched");
  const failed = status.items.filter((i) => i.state === "error");
  const failedWithoutCache = failed.filter((i) => !i.fetchedAt);
  const failedWithCache = failed.filter((i) => i.fetchedAt);
  const okCount = status.items.filter((i) => i.state === "ok").length;
  const fetchedAts = status.items.map((i) => i.fetchedAt).filter(Boolean).sort();
  const allHaveCache = status.items.length > 0 && fetchedAts.length === status.items.length;
  const oldestFetchedAt = allHaveCache ? (fetchedAts[0] ?? "") : "";

  // 出典行: 全項目が正常に揃っている場合のみ、最古の取得日で代表させる。
  // 未取得・失敗がある場合は単一日付で代表させず、項目一覧の表示に委ねる。
  let sourceLine: string;
  if (unfetched.length === 0 && failed.length === 0 && oldestFetchedAt) {
    sourceLine = `データ: 17Lands（${formatJstDate(oldestFetchedAt)}取得）`;
  } else if (failed.length > 0 && unfetched.length > 0) {
    // 保持データゼロで初回取得失敗と未取得が混在する場合もここで拾う。
    // fetchedAts.length===0 の判定より前に置かないと、未取得項目が
    // 出典行から消えてしまう
    sourceLine = "データ: 17Lands（一部取得失敗・未取得、取得日は項目ごとに表示）";
  } else if (fetchedAts.length === 0 && failed.length === 0) {
    sourceLine = "データ: 17Lands（未取得）";
  } else if (fetchedAts.length === 0) {
    sourceLine = "データ: 17Lands（取得失敗・保持データなし）";
  } else if (failed.length > 0) {
    sourceLine = "データ: 17Lands（一部取得失敗・取得日は項目ごとに表示）";
  } else {
    sourceLine = "データ: 17Lands（一部未取得・取得日は項目ごとに表示）";
  }

  let headline: string;
  if (status.fetching) {
    headline = "取得中です";
  } else if (failed.length > 0 && failedWithoutCache.length === status.items.length) {
    headline = "17Lands統計の取得に失敗しました（保持データなし）";
  } else if (failed.length > 0) {
    const parts: string[] = [];
    if (failedWithoutCache.length > 0) parts.push(`保持データなし${failedWithoutCache.length}項目`);
    if (failedWithCache.length > 0) parts.push(`前回データ保持${failedWithCache.length}項目`);
    headline = `失敗${failed.length}項目（${parts.join("・")}）`;
    if (unfetched.length > 0) headline += `／未取得${unfetched.length}項目`;
  } else if (unfetched.length === status.items.length && status.items.length > 0) {
    headline = "17Lands統計は未取得です";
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
    failedWithoutCache,
    failedWithCache,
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
  if (item.state === "error" && !item.fetchedAt) {
    // 初回取得失敗。保持データがないことを「未取得」とは言わない
    return `${item.label}: 取得失敗（保持データなし: ${item.error || "不明なエラー"}）`;
  }
  if (item.state === "unfetched" || !item.fetchedAt) {
    return `${item.label}: 未取得`;
  }
  const when = `${formatJstDateTime(item.fetchedAt)} JST`;
  if (item.state === "error") {
    return `${item.label}: 前回 ${when}（最新取得に失敗: ${item.error || "不明なエラー"}）`;
  }
  return `${item.label}: ${when}`;
}
