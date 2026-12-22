import { describe, expect, test } from "bun:test";
import { isTransportError, withJudgeRetry } from "./judgeRetry";

const noSleep = async () => {};

describe("withJudgeRetry", () => {
  test("通常判定は通信例外で再試行し、保存済み判定を受け取る", async () => {
    let calls = 0;
    const result = await withJudgeRetry(
      false,
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("network timeout");
        return { ok: true, cached: true };
      },
      0,
      noSleep,
    );
    expect(calls).toBe(2);
    expect(result).toEqual({ ok: true, cached: true });
  });

  test("強制再判定は応答が失われても再試行しない（二重生成防止）", async () => {
    let calls = 0;
    await expect(
      withJudgeRetry(
        true,
        async () => {
          calls += 1;
          throw new Error("network timeout");
        },
        0,
        noSleep,
      ),
    ).rejects.toThrow("network timeout");
    expect(calls).toBe(1);
  });

  test("サーバーの明示的失敗（ok: false）は再試行しない", async () => {
    let calls = 0;
    const result = await withJudgeRetry(
      false,
      async () => {
        calls += 1;
        return { ok: false, error: "判定の生成に失敗しました" };
      },
      0,
      noSleep,
    );
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
  });

  test("通信エラー以外の例外は再試行せず即座に投げる", async () => {
    let calls = 0;
    await expect(
      withJudgeRetry(
        false,
        async () => {
          calls += 1;
          throw new SyntaxError("Unexpected token in JSON");
        },
        0,
        noSleep,
      ),
    ).rejects.toThrow("Unexpected token");
    expect(calls).toBe(1);
  });

  test("通常判定の再試行は最大2回まで", async () => {
    let calls = 0;
    await expect(
      withJudgeRetry(
        false,
        async () => {
          calls += 1;
          throw new Error("network timeout");
        },
        0,
        noSleep,
      ),
    ).rejects.toThrow("network timeout");
    expect(calls).toBe(3);
  });
});

describe("isTransportError", () => {
  test("混雑応答は通信エラーとして再試行対象", () => {
    expect(
      isTransportError(
        new Error("The app is busy right now. Please try again in a moment."),
      ),
    ).toBe(true);
  });

  test("一般的な再試行案内だけのエラーは再試行対象外", () => {
    expect(isTransportError(new Error("Invalid request. Please try again"))).toBe(false);
    expect(isTransportError(new Error("This resource is busy"))).toBe(false);
  });
});
