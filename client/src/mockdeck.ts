// mockdeck.ts — モックドラフトのデッキ構築UI用ヘルパー。
// プール（ピックしたカード）とメイン／サイドの割当、基本地形枚数から
// 既存の分析・判定が読めるデッキリスト形式を組み立てる。

export interface PoolCard {
  index: number;
  name: string;
  image: string;
}

export interface Basics {
  W: number;
  U: number;
  B: number;
  R: number;
  G: number;
}

export const BASIC_NAMES: Record<keyof Basics, string> = {
  W: "Plains",
  U: "Island",
  B: "Swamp",
  R: "Mountain",
  G: "Forest",
};

export const EMPTY_BASICS: Basics = { W: 0, U: 0, B: 0, R: 0, G: 0 };

export function basicsTotal(basics: Basics): number {
  return basics.W + basics.U + basics.B + basics.R + basics.G;
}

// メインデッキの総枚数（プールのメイン分＋基本地形）。
export function mainTotal(pool: PoolCard[], side: ReadonlySet<number>, basics: Basics): number {
  const mainCards = pool.filter((c) => !side.has(c.index)).length;
  return mainCards + basicsTotal(basics);
}

// 判定可能条件: メインデッキが40枚以上（40枚未満は許可しない）。
export function canJudge(pool: PoolCard[], side: ReadonlySet<number>, basics: Basics): boolean {
  return mainTotal(pool, side, basics) >= 40;
}

function countLines(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()].map(([name, n]) => `${n} ${name}`);
}

// 既存形式のデッキリスト（Deck / Sideboard）を組み立てる。
export function buildMockDeckText(
  pool: PoolCard[],
  side: ReadonlySet<number>,
  basics: Basics,
): string {
  const mainNames = pool.filter((c) => !side.has(c.index)).map((c) => c.name);
  const sideNames = pool.filter((c) => side.has(c.index)).map((c) => c.name);
  const lines = ["Deck", ...countLines(mainNames)];
  for (const color of ["W", "U", "B", "R", "G"] as (keyof Basics)[]) {
    const n = basics[color];
    if (n > 0) lines.push(`${n} ${BASIC_NAMES[color]}`);
  }
  if (sideNames.length) {
    lines.push("", "Sideboard", ...countLines(sideNames));
  }
  return lines.join("\n") + "\n";
}
