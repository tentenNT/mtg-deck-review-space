# precompute.json の生成

`client/src/assets/precompute.json`（カードの役割タグ、色ペア別GIH、トロフィーデッキ中央値、採用率など）は、このフォルダの `precompute.py` で生成します。判定のたびに外部データへアクセスしないための事前計算です。

## 入力

- `DATASET_DIR`: 17Lands Public Datasets（CC BY 4.0）を加工したparquet群のフォルダ。`cards.parquet`、`card_ratings.parquet`、`color_ratings.parquet`、`archetype_ratings.parquet`、`trophy_decks.parquet`、`meta.json` を含みます
- `CACHE_DIR`: Scryfall由来のキャッシュ置き場（無ければ空として扱います）
  - `trk_tagger_tags.json`: Scryfall Tagger（oracle-tags）のカード名→タグ一覧
  - `scryfall_trk_en.json`: Scryfallのセット取得結果（P/Tとレイアウトの補完用）

## 実行

```bash
DATASET_DIR=<加工済みparquetのフォルダ> CACHE_DIR=<キャッシュのフォルダ> \
  python3 tools/precompute/precompute.py
```

出力先は環境変数 `OUT_PATH` で変えられます。既定は `client/src/assets/precompute.json` です。

依存関係は Python 3.12 系で、`pandas` と parquet 読み取りエンジンの `pyarrow` です（`pandas.read_parquet()` はエンジン無しでは実行できません）。

```bash
pip install pandas pyarrow
```

動作確認済みの組み合わせは Python 3.12.3 / pandas 3.1.2 / pyarrow 26.0.1 です。

## roles の変換規則（`merged_roles()`）

Scryfall Taggerのタグのみから分析用roleへ変換します。オラクルテキストのヒューリスティック補完や手動上書きは使いません（誤一致で除去でないカードに `removal` が付いたため）。Taggerで役割が付かないカードは役割なしとして扱います。複数の独立した機能を持つカードは複数のroleを持ちます。

| role | 条件 |
|---|---|
| `removal` / `removal_conditional` | Taggerに `removal-creature` / `sweeper` / `removal-sacrifice` がある。fight系・toughness・sacrificeタグ、または `modal` タグがあれば条件付き。死亡時ダメージ（`death_ping`）は除去に含めない |
| `removal_noncreature` | Taggerに `removal-artifact` / `removal-enchantment` がある。**通常のクリーチャー除去枚数には含めず**、判定パケットで別枠集計する。対象の違いは `tagger` 原文にも保持される |
| `bite` | `one-sided-fight` / `removal-fight` |
| `trick` / `aura_trick` | `combat-trick`（カードタイプがAuraなら `aura_trick`。役割の有無自体はタグで決まる） |
| `counterspell` | `counterspell*` |
| `bounce` | `bounce` / `removal-bounce` |
| `draw` | `draw` / `pure-draw` / `cantrip` / `impulsive-draw` 等 |
| `ramp` | `ramp` / `land-ramp` / `mana-rock` / `mana-dork` 等 |
| `death_ping` | `death-trigger-self` と burn系（`burn-creature` / `removal-burn`）の両方 |

性質の異なる効果は混同しません。たとえばタップ封じオーラ（`lockdown-creature`）は現時点で除去roleに含めず、必要になれば独立roleとして扱います（Issue #23）。

## データ更新の流れ

1. 17Lands公開データセットを再取得・加工して `DATASET_DIR` を更新する
2. Scryfall Taggerとセット情報のキャッシュを更新する
3. `precompute.py` を実行して `precompute.json` を再生成する
4. 差分を確認し、Pull Requestで提案する
