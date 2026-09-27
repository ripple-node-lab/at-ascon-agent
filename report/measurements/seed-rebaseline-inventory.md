# report/ seed 依存数値の棚卸し（PR #30 merged tree 再ベースライン）

PR #30（upstream `NyxFoundation/eris-agent-simulator` 同期、merge commit `00686f3`）で
**stress スケジュールの seed 導出**が変わった:

- 旧: `Rng(seed ^ STRESS_SEED_SALT)`（`seed` は `--seed` そのもの）
- 新: variation を持つ event が 1 つでもあれば `mix32((seed ^ STRESS_SEED_SALT) ^ configDigest(configs))`
  （`core/src/realtime/events.ts:391-396`）。`configDigest` は regime YAML の event 列を canonical JSON 化して
  FNV-1a した値 → **同じ `--seed` 101 でも regime 定義が違えば別スケジュール**。calm（stress event 無し）のみ
  導出が不変。

加えて regime 側の trapezoid パラメータが範囲化された（crash / spike: `count: [1,2]`、`flipProb: 0.25`、
`recoverFrac: [0.4,1.0]`、ramp/hold/decay 範囲;cdp-incident / lending-incident: crash に `recoverFrac` 範囲
+ trapezoid 範囲）。「gap は満額埋まる」「1 回だけ発火」といった前提が seed 次第で崩れる。

したがって **`report/` 内の seed 別数値は原則すべて pre-merge（旧導出）の値**。本書はどの数値が
seed 依存か、今回の再計測で更新したかを一覧化したもの。

## 凡例

- **[REBASELINED]** = 本 PR で merged tree 上で再計測・差し替え済み
- **[STALE]** = seed 依存で旧導出の値。今回は再計測せず、数値は「PR #30 以前のスケジュールで取得」として扱う
- **[UNCHANGED]** = seed 非依存（構造・設計の記述）なので据え置き

## 1. `report/ascon-report-draft.md`

| 箇所 | 数値 / 主張 | 状態 |
|---|---|---|
| L8 実行順ジッター ±3,600 USDC | 双子 alpha 差の帯域 | **[REBASELINED]** → `measurements/jitter-band-merged.json`（3 体 clone、cdp#101 ×2 + calm#101） |
| L16 Aave 清算寄与 | noliq cdp#1414 −2,179 α vs frozen +117 | [STALE] — seed 1414 sweep。再計測対象外（sweep 全体の再実行は本 PR のスコープ外） |
| L18 EV フロア | ablation-param +300α → 別 seed 全敗 | [STALE] |
| L42 未検証レジーム sweep | vuln/spike/launch/whale × 1414,1515 上位 9 位独占等 | [STALE] |
| L51 docker 既定 | calm/lending ×1414 standings hedge 59.87 > arb 52.84 > venue 50.85 | [STALE]（docker 起動確認自体は seed 非依存、standings 数値は seed 依存） |
| L52 長時間安定性 | seed 2020、cex-drift −13k | [STALE] |
| L62 informed-flow 実測 | seeds 3030/4040/2020、4-13 tx、−$150〜+$750、\|div\| 34-55bps | [STALE] |
| L69-80 45k aging | seed 1414: arb +9,127 / hedge +2,317、informed-flow +2,715/+3,292（T 55.1/58.9）等 | [STALE] — 発火動作（償還×4、清算成功、revert 0）は構造的事実として残るが alpha 絶対値は旧導出 |
| L86 SP underwrite | cdp#101 +0.408/+0.533 WETH、nosp 比 +1,328 α | [STALE]（cdp#101 は merged tree で crash が 170→250 ブロック・14.6% に移動済みのため旧数値は別スケジュールのもの） |
| L93 非回帰 | cdp#101 ×360 alpha Δ+341（過去帯域内） | [STALE] — 「過去帯域」参照先の ±3.6k 帯域は [REBASELINED] で更新 |
| L97-100 Sweep B | 12 シナリオ × 13 agents、1414/1515 standings 列 | [STALE] |
| L104-114 レジーム分担表 | +1,095〜+1,603 α、+1,328、−2,179、+659/+1,634、+2,715/+3,292 | [STALE]（数値はすべて旧 sweep 由来） |
| L116-120 seed 分散・T 相対の注意 | mu +2,800〜3,000 / ≤354、±3.6k 帯域 | 帯域は [REBASELINED]。mu の数値自体は [STALE] |
| L122-135 Atomic redemption | cdp#1414 +771/−136、cdp#3030 +1743/−280、12,482/17,788 USDC、ON−OFF +2,443/+3,610、pair 4,095/6,183 vs 1,824/3,135 | [STALE] |
| L137-152 merged main @aec6bdb sweep | seeds 101/202、whale +2,203/+3,324、vuln +308/+388・+412/+463、crash +659/+1,634 等 | [STALE] — aec6bdb は本 PR #30 前の merged main。全て旧導出 |
| L164-226 TCA cdp#101 | alpha arb +4,347 / hedge +5,251、recon Δ 4/4、gap lifecycle +2,971/+2,170、IS +252/+424 等 | **[REBASELINED]** → `tca/cdp-101.md`（merged tree 再生成） |

## 2. `report/measurements/gap-measurement-report.txt`

| ブロック | 状態 |
|---|---|
| v1（`gmx-gap-measurement-v1`、commit c5176a87、spot 実装） | [UNCHANGED] — spot 実装は削除済みで再現不能。**歴史記録として保持** |
| v2（`gmx-gap-measurement-v2`、commit 11856e8c、GMX 版） | **[REBASELINED]** → `gmx-gap-measurement-v3` ブロック + `gap-v3.json`（merged tree、commit cf0be74、deploy fp `d6927233`）。旧導出の v2 値は保持し「PR #30 以前」と明記 |

**v3 結果サマリ**（roster `gap-recovery.yaml`、360 blocks、`--seconds 0`。gap 寄与 = `ascon-arb` − `ascon-nogap`）:

| regime#seed | drawn schedule（merged tree） | arb / nogap / noop P | gap 寄与 |
|---|---|---|---|
| crash#101 | crash 19.1% @abs1423-1442（ramp2/hold7/decay10、**recoverFrac 0.676**）+ pull 58.5% | −14,931 / −17,985 / −19,762 | **+3,055** |
| cdp-incident#101 | crash 14.6% @1440-1456（**recoverFrac 0.436** = 最深残差）+ pull 59.1% + eusdDepeg 80.5% | −23,784 / −23,848 / −26,297 | **+64** |
| lending-incident#101 | crash 14.2% @1370-1389（recoverFrac 0.699）+ pull 49.0%、Aave victim×2 清算 | −9,242 / −10,884 / −13,554 | **+1,642** |
| spike#101 | **count=2**: spike +16.9% @1332-1352（rf 0.687）→ **flip して crash −20.2%** @1406-1421（rf 0.638）+ pull×2 | +358 / −4,624 / −7,566 | **+4,982** |
| calm#101 | なし | +555 / +521 / +322 | +34（ゼロ発火、誤検知なし） |

読みどころ: gap モジュールは全 4 ストレスレジームで発火し全て正寄与。最大は spike#101
（上向き spike の short + flip crash の long の両方を取った +4,982）。cdp-incident では
crash の recoverFrac が 0.436 と浅く残差が大きい一方、eUSD depeg 側の損失が支配的で
gap 寄与は小さい。calm では発火ゼロ（誤検知なし）を維持。

**複製実行（同一 merged tree・別 deploy fp `c09ec9e0`、本セッションのローカル計測）** —
全レジームで noop P が bit 一致（環境は完全決定的）。一方 arb−nogap 双子差は実行順ジッターを含み、
**レジーム単位では ±2-3k 幅でばらつく**が **5 レジーム合計は +9,776（child）/ +9,795（local）で
19 USDC 差に一致**:

| regime#101 | child gap（arb−nogap） | local gap | 一致度 |
|---|---:|---:|---|
| crash | +3,055 | +3,417 | 符号・桁一致（+3〜3.4k） |
| cdp-incident | +64 | +3,142 | 大きく変動（双子間の split 揺れ） |
| lending-incident | +1,642 | −1,199 | **符号反転**（−1.2k〜+1.6k 帯） |
| spike | +4,982 | +4,570 | 符号・桁一致（+4.6〜5.0k） |
| calm | +34 | −135 | 両者 ~0（発火ゼロ、jitter のみ） |
| **5 レジーム合計** | **+9,776** | **+9,795** | **Δ 19 USDC** |

解釈: gap モジュールの総寄与（~+9.8k/5 レジーム）は複製に対して安定だが、per-regime の配分は
双子の実行順ジッターで再配分される（crash と spike の magnitude が大きい局面ほど安定）。
レジーム別の数字は「符号と桁」で読み、±2-3k の差は jitter として扱う。

## 3. `report/tca/cdp-101.md` + `cdp-101.trades.json`

- **[REBASELINED]** — merged tree で `report/tca/tca.py` を再実行し両ファイルを上書き
  （crash が block 170@12.4% → 250@14.6% に移動したため tx 明細ごと新スケジュールのもの）

## 4. `report/ascon-new-edges.md`

| 箇所 | 状態 |
|---|---|
| E1 レジーム表（crash/spike の固定 trapezoid 値） | [UNCHANGED] — 表に「PR #30 以前の固定値」と明記済み（本 PR で注記追加）。v3 計測の drawn_events が新実態 |
| E3 RNG 予測可能性 | [UNCHANGED] — 導出式を `mix32(...)` に更新済み。configDigest は公開 YAML の FNV-1a で依然予測可能という結論は変わらず |
| E1/E2/E4-E6 の計測エピソード（cdp#101 等の数字） | [STALE] — 各エピソードの seed 数値は旧導出 |

## 5. `report/edge-facts.md`

- [UNCHANGED] — プロトコル実装の事実台帳（行番号つき構造記述）。seed 数値をほぼ含まない
  （victim ID の `eris-stress-victim:${seed}:${i}` は仕様記述で実測値ではない）

## 6. `report/ascon-operator-question-gmx-flow.md`

- [STALE] — `flow-gmx:uninformed` の gas 枯渇は informed-flow#1414 × 45k blocks の観測。
  質問内容（背景フロー停止の事実）は構造的事象として有効だが「~95%」の頻度は旧導出 run の観測

## 再計測のスコープ外（明示）

以下は seed 依存だが本 PR では再計測しない（要全 sweep / aging 再実行 = 別途大規模ジョブ）:

- Sweep A/B（12 regime × seeds 101/202/1414/1515）の standings・alpha 一覧
- 45k-block aging（6 トラック）の alpha 絶対値
- Atomic redemption の ON−OFF delta（cdp#1414/#3030）
- ablation 各種（nored/noliq/nosp/nodef/oldcfg 等の双子差）
- informed-flow / EV floor / docker 既定の数値

これらは上表で [STALE] と明示した。提出レポートに転記する際は
「PR #30 以前のスケジュールで取得、絶対値は参考値」と断ること。
