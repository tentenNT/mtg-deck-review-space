// markdown.ts のテスト（判定文表示の統一）。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import { parseInline, parseMarkdownBlocks } from "./markdown";

describe("Markdownパーサ", () => {
  test("見出し・太字・箇条書きを構造化する", () => {
    const blocks = parseMarkdownBlocks(
      "## 総合評価\n**B-**。除去不足が上限を下げた。\n\n- 除去 **5枚**\n- トリック 1枚\n",
    );
    expect(blocks[0]).toEqual({
      type: "heading",
      level: 2,
      segments: [{ text: "総合評価" }],
    });
    expect(blocks[1]!.type).toBe("paragraph");
    if (blocks[1]!.type === "paragraph") {
      expect(blocks[1]!.segments[0]).toEqual({ text: "B-", bold: true });
    }
    expect(blocks[2]!.type).toBe("list");
    if (blocks[2]!.type === "list") {
      expect(blocks[2]!.ordered).toBe(false);
      expect(blocks[2]!.items.length).toBe(2);
      expect(blocks[2]!.items[0]![1]).toEqual({ text: "5枚", bold: true });
    }
  });

  test("番号付きリストと引用（補足）を分ける", () => {
    const blocks = parseMarkdownBlocks("1. 除去を優先する\n2. 2マナ生物を4枚以上\n\n> 補足: 小サンプルは割り引く\n");
    expect(blocks[0]!.type).toBe("list");
    if (blocks[0]!.type === "list") expect(blocks[0]!.ordered).toBe(true);
    expect(blocks[1]!.type).toBe("quote");
  });

  test("表をヘッダと行に分ける", () => {
    const blocks = parseMarkdownBlocks(
      "| 項目 | 評価 | 根拠 |\n|---|---|---|\n| カーブ | A- | 中央値一致 |\n| 除去 | B- | 5枚 |\n",
    );
    expect(blocks.length).toBe(1);
    expect(blocks[0]!.type).toBe("table");
    if (blocks[0]!.type === "table") {
      expect(blocks[0]!.header.length).toBe(3);
      expect(blocks[0]!.rows.length).toBe(2);
      expect(blocks[0]!.rows[0]![1]![0]!.text).toBe("A-");
    }
  });

  test("Markdownでない旧形式の判定文も段落として読める", () => {
    const blocks = parseMarkdownBlocks("# 判定文 2026-12-20\n\n総合 C+。除去2枚。\n\n組み直し案：安定版を推奨。\n");
    expect(blocks[0]!.type).toBe("heading");
    expect(blocks[1]!.type).toBe("paragraph");
    expect(blocks[2]!.type).toBe("paragraph");
  });

  test("インラインコードを分ける", () => {
    const segs = parseInline("`generation` が増える");
    expect(segs[0]).toEqual({ text: "generation", code: true });
    expect(segs[1]!.text).toContain("が増える");
  });
});
