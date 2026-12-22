// 判定リクエストの自動再試行。
//
// 生成は60秒以上かかることがあり、サーバーで成功していてもクライアント
// 通信が先に失敗する。通常判定（force=false）では再試行時に保存済み判定が
// キャッシュとして返るため、通信例外の再試行は安全。
// 強制再判定（force=true）は、応答が失われた後の再試行が「開始時点の
// generation」を読み直して直前の生成を受け入れず、二重生成になるため
// 再試行しない。サーバーが明示的に返した失敗（ok: false）は例外ではない
// ので、ここでは再試行対象にならない。
export async function withJudgeRetry<T>(
  force: boolean,
  call: () => Promise<T>,
  delayMs = 3000,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  if (force) return call();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await call();
    } catch (err) {
      lastError = err;
      if (attempt < 2) await sleep(delayMs);
    }
  }
  throw lastError;
}
