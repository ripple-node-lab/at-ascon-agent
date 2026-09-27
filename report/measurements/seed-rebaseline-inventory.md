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

| 箇所（節見出し。行番号は編集でずれるため見出しで特定） | 数値 / 主張 | 状態 |
|---|---|---|
| 「計測基盤の確立」ジッター帯域 ±3,600 USDC | 双子 alpha 差の帯域 | **[REBASELINED]** → `measurements/jitter-band-merged.json`（3 体 clone、cdp#101 ×2 + calm#101）。観測最大 1,751 はこの 9 pairwise 標本の最大値で、帯域が縮小した主張ではない |
| 「モジュール寄与」表 全体 | +1,095〜+1,603 α（+18〜20T）、noliq −2,179 vs +117、−150bps 浅型 +816/T64.7 vs −254/T43.4、EV フロア +300α→全敗、peg 120bps vs 60bps | [STALE] — 表の数値自体は旧 sweep 由来。**ただし merged tree で ablation 双子を再計測済み**（`measurements/ablation-merged.json`、cdp#101/1414/3030 + lending#101/1414 + depeg-persist#101、10 体ロスター）→ §7 参照 |
| 「主要なバグ修正」効果量 | nored 偽優位 +1,186→+870 | [STALE] — 単発 run の数値 |
| 「提出構成」「LLM 改訂ループの観察」 | 構成・障害の記述（401、num_ctx、タイムアウト等） | [UNCHANGED] — seed 依存数値なし（モデル呼出時間は環境観測） |
| 「未検証レジーム sweep」 | vuln/spike/launch/whale × 1414,1515 上位 9 位独占、venue-arb −9.7 α、multi-arb −583 α | [STALE] |
| 「提出直前の最終検証」docker 既定 | calm/lending ×1414 standings hedge 59.87 > arb 52.84 > venue 50.85 | [STALE]（docker 起動確認自体は seed 非依存、standings 数値は seed 依存） |
| 同・長時間安定性 | seed 2020、cex-drift −13k | [STALE] |
| 「設計思想的な裏付け」informed-flow 実測 | seeds 3030/4040/2020、4-13 tx、−$150〜+$750、\|div\| 34-55bps | [STALE] |
| 「長時間エージング検証」45k 表 | seed 1414: arb +9,127 / hedge +2,317、informed-flow +2,715/+3,292（T 55.1/58.9）、18,049 USDC @868bps、178/851k 等 | [STALE] — alpha 絶対値は旧導出。**衛生側のみ縮小 soak で再確認**: `measurements/aging-lite-merged.json`（1440 ブロック × cdp/informed-flow/crash/lending @seed1414、全 4 ランで revert 0・decide timeout 0・エラー 0、module 発火あり）|
| 「SP underwrite」実測 | cdp#101 +0.408/+0.533 WETH、nosp 比 +1,328 α | [STALE]（cdp#101 は merged tree で crash が 170→250 ブロック・14.6% に移動済みのため旧数値は別スケジュールのもの） |
| 「Revert サーキットブレーカー」非回帰 | cdp#101 ×360 alpha Δ+341（過去帯域内） | [STALE] — 「過去帯域」参照先の ±3.6k 帯域は [REBASELINED] で更新 |
| 「Sweep B 回帰」 | 12 シナリオ × 13 agents、1414/1515 standings 列 | [STALE] |
| 「レジーム分担」表 | +1,095〜+1,603 α、+1,328、−2,179、+659/+1,634、+2,715/+3,292 | [STALE]（数値はすべて旧 sweep 由来） |
| 「採点評価上の注意」 | mu +2,800〜3,000 / ≤354、帯域、双子差の扱い | 帯域は [REBASELINED]。mu の数値自体は [STALE]。双子差の jitter caveat は複製実行の観測で追記済み（§2 参照） |
| 「Atomic eUSD redemption」 | cdp#1414 +771/−136、cdp#3030 +1743/−280、12,482/17,788 USDC、ON−OFF +2,443/+3,610、pair 4,095/6,183 vs 1,824/3,135 | [STALE] — merged tree 双子差は `ablation-merged.json`（cdp#3030 で hedge ON−OFF Δ +2,642 ≈ 旧 +3,610 と同方向;cdp#101/1414 では ±500 内の jitter 域）→ §7 参照 |
| 「Regression sweeps on merged main @aec6bdb」 | seeds 101/202、whale +2,203/+3,324、vuln +308/+388・+412/+463、crash +659/+1,634 等 | 部分 **[REBASELINED]** → `measurements/sweep-a-merged.json`（calm/cex-drift/informed-flow/whale ×101,202 + informed-flow 3030/4040/2020、11 runs、child cff5ac55）。sweep B（lending/crash/depeg/vuln）と ×1414/1515 は継続計測中 |
| 「長時間 run での atomic 不発の原因確定」 | cdp#1414、973.7bps 窓、193+ ブロック不活性化、`blocksRemaining 0` | [STALE] — 診断対象の run は旧導出。原因（`run.seconds: 300` の wall-clock ゲート）は構造的事実で不変だが窓の深さ・ブロック番号は旧スケジュールの観測 |
| 「TCA」節 実測表 | alpha arb +4,347 / hedge +5,251、recon Δ 4/4、gap lifecycle +2,971/+2,170、IS +252/+424 等 | **[REBASELINED]** → `tca/cdp-101.md`（merged tree 再生成） |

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

## 7. 追加再計測（#31 後続、merged tree `a4393b4`）

当初「スコープ外」としていた分を追加計測。**注意: ON−OFF 差は ±2-3k の双子 jitter 帯の内側が多く、
1 seed の符号だけではモジュール優劣を断定できない**（§2 の複製実行が示す通り）。

### 7.1 Ablation 双子（`measurements/ablation-merged.json`、10 体、360 blocks、frozen）

ΔP = OFF 双子 − ON（正 = モジュールが P を下げた）:

| regime#seed | nored | noliq | nosp | nodef | noatomic | hedge-nored | hedge-noatomic |
|---|---:|---:|---:|---:|---:|---:|---:|
| cdp#101 | +851 | +2,252 | +1,326 | +1,654 | +2,809 | −922 | +25 |
| cdp#1414 | +110 | +179 | +1,627 | +4 | +418 | −670 | −52 |
| cdp#3030 | −915 | −558 | −494 | −1,333 | +415 | −1,142 | −2,642 |
| lending#101 | +196 | +2,163 | +431 | +102 | +223 | +1,857 | +4,812 |
| lending#1414 | +1,840 | +1,506 | +394 | +871 | +2,444 | −852 | +578 |
| depeg-persist#101 | +193 | +50 | +425 | −14 | +141 | −409 | −195 |

読みどころ: hedge では redemption 無効が cdp 系 3 seed で一貫して悪化（−670〜−1,142）。
arb ではモジュール OFF が cdp#101 で一斉に正（別スケジュールへの再配列のため+ jitter）。
**seed 横断で符号が揃わない差は jitter 扱い**。depeg-persist#101 は noop +322.08 が pre-merge と一致
（変化要素を持たない唯一のレジーム = 導出不変の確認実験）。

### 7.2 Aging-lite（`measurements/aging-lite-merged.json`、1440 blocks ×4、seed 1414）

45k 再実行はセッション内では不可のため縮小 soak。全 4 ランで revert 0 / decide timeout 0 /
エラー 0、module 発火（curve/balancer swap、bundle、liquity、GMX）を確認 — 衛生主張は merged tree でも維持。
alpha 絶対値は 1440 blocks の参考値として記載（45k の置き換えではない）。

### 7.3 Sweep A（`measurements/sweep-a-merged.json`、11 runs、child cff5ac55、fp f288108b）

calm/cex-drift/informed-flow/whale ×101,202 + informed-flow 3030/4040/2020。arb/hedge とも alpha 正が全般
（calm#202 の arb alpha −33、T 40.7 < noop 45.4 が唯一の負）。whale alpha が +7,158/+3,386 と旧 +2,203/+3,324
より大きい — 新スケジュールは 1 run に whale event 3-5 回を引く。AtomicRedeem 無条件 deploy の旧所見は
upstream 側で `buyEdge > 0` ゲート済み（11 ランで deploy 0）。

### 7.4 Sweep B（`measurements/sweep-b-merged.json`、9 runs、child 6082a057、fp b15a8d99）

lending/crash/depeg/vuln ×101,202 + depeg-persist#101。**全 9 ランで own-tx revert 0**
（旧 sweep の lending revert 45×4 は消滅 — merged tree の revert breaker + スケジュール変更で解消）。
alpha は lending +6,707/+3,622 arb/hedge、crash +5,446/+4,650、vuln +706〜+796（旧 +308/+463 より大）、
depeg#202 のみ hedge が noop 負け（−53）。AtomicRedeem deploy 0 回（lazy 化済み、DAI depeg には不発で正しい）。

### 7.5 TCA 拡張（`tca/lending-incident-101.md`、`tca/crash-101.md` + trades.json、child afe4f55b、fp bfd32344）

lending#101: arb α3,540/net4,520、hedge α4,443/net4,423、recon Δ3。victim 清算を 1:1 分割、
gap(GMX) +1,812 hedge/+777 arb、defense-sell 1,818 が arb 最大グループ。
crash#101: arb α4,842/net8,079、hedge α5,809/net9,161、recon Δ3/5。gap+defense+venue-arb のみ発火、
revert 0（arb は pre-send 拒否 4）。recon は全 run ≤5 USDC。

### 7.6 Jitter 帯域拡張（`jitter-band-merged-2.json`（本セッション）+ `jitter-band-merged-3.json`（child daa53d9d））

追加 6 レジーム/シード × 3 体双子 = 18 pairwise 追加（計 27）。**観測最大 |ΔP| = 3,332**（crash#101、
本セッション）、|Δalpha| 最大 2,532（spike#101、child）。帯域推定は 1,751 → 3,332 に拡大
（「縮小していない」に加え拡大方向も観測）。初発散は全レジームで同一形状: 1 体だけが 140.9bps の
一過性 curve gap を 1 ラウンド早く捉える。

### 7.5 Sweep seeds 1414/1515（`sweep-s1414-1515-merged.json`、16 runs、child 3bdf4494、fp 57ff5f05）

全 8 レジーム ×1414/1515 完走。seed 1414 は arb/hedge alpha が全レジームで正
（最大 whale +5,252、次点 lending +5,398/+5,917）。seed 1515 は calm/cex-drift/informed-flow/depeg で
arb alpha が負〜微細（−94〜+151）で T も低い側に散る一方、whale +5,229/+6,349 と crash +3,115/+1,724 は
依然正 — **seed 1515 の良化なし系レジームは alpha が潰れる一方、ストレス系は残る**という非対称性が
merged tree で観測される。revert は全 16 run で 0。

### 7.6 TCA 拡張（`tca/lending-incident-101.md`、`tca/crash-101.md` + trades.json、child afe4f55b、fp bfd32344）

lending#101: arb α3,540/net4,520、hedge α4,443/net4,423、recon Δ3。victim 清算を 1:1 分割、
gap(GMX) +1,812 hedge/+777 arb、defense-sell 1,818 が arb 最大グループ。
crash#101: arb α4,842/net8,079、hedge α5,809/net9,161、recon Δ3/5。gap+defense+venue-arb のみ発火、
revert 0（arb は pre-send 拒否 4）。recon は全 run ≤5 USDC。

### 7.7 Jitter 帯域拡張（`jitter-band-merged-2.json`（本セッション）+ `jitter-band-merged-3.json`（child daa53d9d））

追加 6 レジーム/シード × 3 体双子 = 18 pairwise 追加（計 27）。**観測最大 |ΔP| = 3,332**（crash#101、
本セッション）、|Δalpha| 最大 2,532（spike#101、child）。帯域推定は 1,751 → 3,332 に拡大
（「縮小していない」に加え拡大方向も観測）。初発散は全レジームで同一形状: 1 体だけが 140.9bps の
一過性 curve gap を 1 ラウンド早く捉える。

## 再計測のスコープ外（残余・明示）

- 45k-block aging の alpha 絶対値（7.2 の縮小 soak で代替）
- 12 regime × 13 agents の standings 順位表（旧ロスター全体の再現は対象外）
- EV floor / docker 既定 / peg 120bps 等、今回のロスターで非対象の数値

これらを提出レポートに転記する際は「PR #30 以前のスケジュールで取得、絶対値は参考値」と断ること。
