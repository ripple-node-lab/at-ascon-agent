# report/ — ASCON レポート track 素材と解析ツール

競技提出コード（`example/agents/ascon-*`）とは独立した、レポート・調査メモ・事後解析スクリプトの置き場。
実行時に読まれるものは無い（`npm run check:boundaries` の対象外）。

| パス | 内容 |
|---|---|
| `ascon-report-draft.md` | レポート track ドラフト本体 — 計測基盤、モジュール寄与、長時間エージング、sweep、レジーム分担、seed 分散と T 相対スコア、意思決定層/執行層 + TCA |
| `ascon-new-edges.md` | ADR・sdk/core 通読による未捕捉エッジの抽出（E1 fair-gap recovery → PR #28、E3 RNG 予測可能性は運営開示推奨） |
| `edge-facts.md` | エッジ抽出時に固めたプロトコル実装の事実台帳（lending / lst / liquity / gmx / stress、行番号付き） |
| `ascon-operator-question-gmx-flow.md` | 運営向け質問: `flow-gmx:uninformed` の gas 枯渇（45k ブロック run の ~95% で GMX 背景フロー停止） |
| `tca/tca.py` | run 成果物 + 生存 anvil から tx 単位の TCA / Implementation Shortfall を分解する外部スクリプト（agent コード非改変） |
| `tca/cdp-incident-101.md` / `tca/cdp-incident-101.trades.json` | cdp-incident#101（360 blocks、両 agent frozen、GMX 有効）の TCA 出力と tx 明細（merge `242b94c` 後に再生成済み。旧 `cdp-101.*` は Round-1 生成物） |
| `tca/lending-incident-101.md` / `tca/crash-101.md` + trades.json | lending-incident#101 / crash#101 の TCA（同じく merge `242b94c` 後に再生成） |
| `measurements/gap-measurement-report.txt` | fair-gap recovery の計測レポート（spot 版 v1 → GMX 版 v2 → merged tree 版 v3 の JSON を連結したログ。crash/cdp/lending/spike/calm × nogap 双子） |
| `measurements/jitter-band-merged{,-2,-3}.json` | 実行順ジッターの merged tree 再計測（3 体 clone、roster `config/rosters/jitter-band.yaml`。-merged.json が初版 9 pairwise、-2/-3 が拡張 18 pairwise。計 27 pairwise の観測最大 |ΔP|=3,332 / |Δα|=3,359 — サンプル統計であり帯域の縮小を主張しない） |
| `measurements/seed-rebaseline-inventory.md` | report/ 内の seed 依存数値の棚卸し — PR #30 後の merged tree で再計測済み/旧値据え置きの一覧 |

## TCA の再実行

```bash
npm run backtest -- --regime cdp-incident --seed 101 --agents config/rosters/<roster>.yaml \
  --agent-sandbox process --blocks 360 --seconds 0 --keep-anvil
python3 report/tca/tca.py runs/<run-id> --agents ascon-arb,ascon-hedge --rpc http://127.0.0.1:8547 --out report/tca/<name>.md
```

`backtest/state/manifest.json`（run ディレクトリの 2 階層上）からトークン・GMX・Aave oracle アドレスを読む。
出力末尾の reconciliation 行（Σ flows @ alphaRefFair − gas vs `summary.json` alpha）が 0.2% 以内であることを確認する（超過時はスクリプトが stderr に WARN を出し、md に **EXCEEDS** と記す）。既知の近似: ステーブル（USDC/DAI/eUSD）は par 評価（採点側は市場マーク。run の最大乖離 bps を md 冒頭に出す）、同一ブロックに複数 own tx がある場合は per-tx 分離不能で WARN + `mixed` 表記。
