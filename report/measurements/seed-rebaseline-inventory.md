# report/ seed 依存数値の棚卸し（再ベースライン台帳）

> **Round 2 進行中（merge `242b94c` / upstream `f816d7c`）**: ADR 0027 でシナリオ乱数が
> **KeyedRng**（`HMAC-SHA256(K, "eris-rng/v1" ‖ seed ‖ salt ‖ counter)` → 53bit）に全面移行し、
> `funding.ethWei` が **100 ETH → 1 ETH** に変更（全 13 regime + sdk 既定）。
> 同一 `--seed` の realization が全て変わるため **§7 以下の [REBASELINED] を含む全 seed 依存数値が
> 再度 [STALE]**。Round 2 の計測結果は `measurements/*-rng.json` に書き、下表のステータスを
> 差し替えていく。**Round 2 の T は規約 §4.3 どおり baseline（noop）を母集団外で計算**
> （§7.7 末尾の旧ロスター caveat が解消）。

---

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
| 「計測基盤の確立」ジッター帯域 ±3,600 USDC | 双子 alpha 差の帯域 | **[REBASELINED → Round2]** → `measurements/jitter-rng.json`（3 体 clone × 8 レジーム、1 run 内 twin spread 観測最大 |Δα| ≈ **4,780**（spike#101）→ 帯域 ~4.8k）。加えて同一 seed replicate で引かれた event 列が一致しても結果が ±3-5k 乖離する非決定性を確認 → §8 |
| 「モジュール寄与」表 全体 | +1,095〜+1,603 α（+18〜20T）、noliq −2,179 vs +117、−150bps 浅型 +816/T64.7 vs −254/T43.4、EV フロア +300α→全敗、peg 120bps vs 60bps | 部分 **[REBASELINED → Round2]** → `measurements/ablation-rng.json`（6 regime/seed、10 体、baseline 除外 T）。Round 2 の双子差は ±4.8k 帯域内で符号が散る — 単 seed 帰属は不能 → §8。EV フロアは `evfloor-rng.json`（floor=0 双子差: whale −4.9k/−6.0k・drift +1.2k/+0.1k・calm ±0.2k） |
| 「主要なバグ修正」効果量 | nored 偽優位 +1,186→+870 | [STALE] — 単発 run の数値 |
| 「提出構成」「LLM 改訂ループの観察」 | 構成・障害の記述（401、num_ctx、タイムアウト等） | [UNCHANGED] — seed 依存数値なし（モデル呼出時間は環境観測） |
| 「未検証レジーム sweep」 | vuln/spike/launch/whale × 1414,1515 上位 9 位独占、venue-arb −9.7 α、multi-arb −583 α | **[REBASELINED → Round2]** → `measurements/sweep-1414-rng.json`（全 8 レジーム ×1414/1515）+ `measurements/standings-rng.json`（7 シナリオ ×1414/1515 × 14 体）。Round 2 では noop が launch/depeg-persist-eusd で T トップ（§8 参照）。旧順位表の個別値は破棄して新 JSON を参照 |
| 「提出直前の最終検証」docker 既定 | calm/lending ×1414 standings hedge 59.87 > arb 52.84 > venue 50.85 | **[REBASELINED → Round2]** → `measurements/docker-parity-rng.json`（calm#101 + lending#1414、全 4 コンテナ起動。calm α: venue +261 > hedge +56 > arb −44；lending α: hedge +4,858 > arb +2,612 > venue +758。初回 run は eris-agent:<id> イメージ未構築で無効 → 再ビルド後の再測値）|
| 同・長時間安定性 | seed 2020、cex-drift −13k | **[REBASELINED → Round2]** → `measurements/stability-rng.json`（calm/crash/cex-drift/lending #2020 matrix、state 持越。noop P −211/−1,973/−361/−891、arb α +279/+4,340/+1,604/+3,598） |
| 「設計思想的な裏付け」informed-flow 実測 | seeds 3030/4040/2020、4-13 tx、−$150〜+$750、\|div\| 34-55bps | **[REBASELINED → Round2]** → `measurements/sweep-a-rng.json`（informed-flow 3030/4040/2020 再計測。arb α +1,977/+409/+279、hedge +2,655/+136/+105） |
| 「長時間エージング検証」45k 表 | seed 1414: arb +9,127 / hedge +2,317、informed-flow +2,715/+3,292（T 55.1/58.9）、18,049 USDC @868bps、178/851k 等 | 45k alpha 絶対値: **完了（6/6）** — depeg-persist-eusd#1414 arb +3,085 / hedge +1,564 / noop −496；calm#1414 arb +3,205 / hedge +4,218 / noop −496；cdp-incident#1414 arb +5,194 / hedge +8,345 / noop −867；crash#1414 arb +361 / hedge +1,436 / noop −4,764；lending-incident#1414 arb +3,687 / hedge +8,568 / noop −939；informed-flow#1414 arb +633 / hedge +1,361 / noop −324（全 revert 0。45k は sweep 上限超過で equity-curve α 未算出=P/netPnl のみ、hedge が 5/6 レジームで逆転優位、eusd のみ arb 優位）。衛生側は **[REBASELINED → Round2]**: `measurements/aging-lite-rng.json`（1440 blocks ×4、revert は ascon-arb@cdp の 1 件のみ・decide timeout 0。1440 ブロック run は alpha 未算出で P/netPnl のみ）|
| 「SP underwrite」実測 | cdp#101 +0.408/+0.533 WETH、nosp 比 +1,328 α | 部分 **[REBASELINED → Round2]** → `measurements/sp-validate-rng.json`（cdp#101: nosp α10,199 vs arb α6,016 — OFF 側優位の単発観測だが ~4.8k 帯域内で帰属不可）。+0.408/+0.533 WETH の絶対値は旧導出 |
| 「Revert サーキットブレーカー」非回帰 | cdp#101 ×360 alpha Δ+341（過去帯域内） | [STALE] — 帯域参照は `jitter-rng.json`（~4.8k）に更新 |
| 「Sweep B 回帰」 | 12 シナリオ × 13 agents、1414/1515 standings 列 | **[REBASELINED → Round2]** → `measurements/standings-rng.json`（7 シナリオ ×1414/1515 × 14 体ロスター） |
| 「レジーム分担」表 | +1,095〜+1,603 α、+1,328、−2,179、+659/+1,634、+2,715/+3,292 | 部分 **[REBASELINED → Round2]** → `ablation-rng.json`（モジュール OFF 双子差）+ `sweep-a/b-rng.json`（レジーム別 α）+ `gap-rng.json`。帯域 ~4.8k 下では単発帰属は不可 → §8 |
| 「採点評価上の注意」 | mu +2,800〜3,000 / ≤354、帯域、双子差の扱い | 帯域は **[REBASELINED → Round2]**（`jitter-rng.json` ~4.8k）。mu の数値自体は [STALE]（1 ETH funding で絶対値スケール縮小） |
| 「Atomic eUSD redemption」 | cdp#1414 +771/−136、cdp#3030 +1743/−280、12,482/17,788 USDC、ON−OFF +2,443/+3,610、pair 4,095/6,183 vs 1,824/3,135 | **[REBASELINED → Round2]** → `measurements/ablation-rng.json`（arb-noatomic −2,275〜+1,488、hedge-noatomic −1,303〜+98 — 符号が散り帯域内、一貫帰属は不可 → §8） |
| 「Regression sweeps on merged main @aec6bdb」 | seeds 101/202、whale +2,203/+3,324、vuln +308/+388・+412/+463、crash +659/+1,634 等 | **[REBASELINED → Round2]** → `sweep-a-rng.json`（11）+ `sweep-b-rng.json`（9）+ `sweep-1414-rng.json`（16）。own-tx revert は lending#1414/1515 のみ計 6（sweep-a/b は 0）、α 正が全般（whale α +6.0-7.8k が最大級、depeg 系は +0.4-1.0k に縮小） |
| 「長時間 run での atomic 不発の原因確定」 | cdp#1414、973.7bps 窓、193+ ブロック不活性化、`blocksRemaining 0` | [STALE] — 診断対象の run は旧導出。原因（`run.seconds: 300` の wall-clock ゲート）は構造的事実で不変だが窓の深さ・ブロック番号は旧スケジュールの観測 |
| 「TCA」節 実測表 | alpha arb +4,347 / hedge +5,251、recon Δ 4/4、gap lifecycle +2,971/+2,170、IS +252/+424 等 | **[REBASELINED → Round2]** → `report/tca/{cdp-incident,lending-incident,crash}-101.{md,trades.json}`（再生成済み。alpha: cdp arb 5,605/hedge 7,201、lending arb 6,044/hedge 3,392、crash arb 1,569/hedge 1,005。recon Δ ≤6、crash hedge の Δ−2 は 0.2% 閾値超過の 1 件）|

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
レジーム別の数字は「符号と桁」で読み、±3.3k 規模（§7.6 の観測最大）までの差は jitter 内の可能性として扱う。

**Round 2（KeyedRng + 1 ETH、`measurements/gap-rng.json`、2026-09-29）** — roster `gap-recovery.yaml`、
360 blocks、`--seconds 0`。gap 寄与 = `ascon-arb` − `ascon-nogap`（alphaUsdc）:

| regime#seed | arb α / nogap α | gap 寄与 | replicate |
|---|---|---:|---|
| cdp-incident#101 | 6,893 / 2,791 | **+4,102** | +3,296（6,288/2,991、符号一致） |
| lending-incident#101 | 5,637 / 570 | **+5,067** | **−2,771**（1,947/4,718、**符号反転**） |
| spike#101 | 4,713 / 2,461 | **+2,252** | — |
| crash#101 | 1,253 / 1,483 | −230 | — |
| calm#101 | 52 / 409 | −357（ゼロ発火レジーム、jitter 域） | — |

重要な相違: 同一 seed replicate では **引かれた stress event 列が一致するにもかかわらず**
結果が大きく乖離する（lending#101 で gap 寄与 +5,067 → −2,771 の符号反転）。
KeyedRng は引かれるイベント列を完全に固定するが、実行順（wall-clock）ジッターは除去しない —
lending#101 は runStartBlock まで同一で乖離したため**非決定性は実行経路に由来**と確定
（cdp#101 は event 列が一致したまま runStartBlock が 1192/1194 に揺れた）。帯域 ~4.8k（jitter-rng.json）下では
regime 単位の gap 寄与は符号レベルでしか読めない。5 レジーム単発合計 +10,835。

## 3. `report/tca/{cdp-incident,lending-incident,crash}-101.{md,trades.json}`

- **[REBASELINED]** — merged tree で `report/tca/tca.py` を再実行し両ファイルを上書き
  （crash が block 170@12.4% → 250@14.6% に移動したため tx 明細ごと新スケジュールのもの）
- **Round 2 再生成済み** — `--keep-anvil` 付き 3 backtest + tca.py を再実行（初回は tca.py の
  引数誤り（`--run` 未対応→位置引数）で空振り、修正して再測・完了）。新 alpha: cdp arb
  5,605/hedge 7,201、lending arb 6,044/hedge 3,392、crash arb 1,569/hedge 1,005

## 4. `report/ascon-new-edges.md`

| 箇所 | 状態 |
|---|---|
| E1 レジーム表（crash/spike の固定 trapezoid 値） | [UNCHANGED] — 表に「PR #30 以前の固定値」と明記済み（本 PR で注記追加）。v3 計測の drawn_events が新実態 |
| E3 RNG 予測可能性 | **[UNCHANGED → 解決済み]** — Round 2 で書き換え済み: ADR 0027 の KeyedRng（HMAC-SHA256）で LCG 状態復元攻撃は消滅。公開鍵は設計上再現可能、ライブ週は運営秘密鍵 |
| E1/E2/E4-E6 の計測エピソード（cdp#101 等の数字） | [STALE] — 各エピソードの seed 数値は旧導出 |

## 5. `report/edge-facts.md`

- [UNCHANGED] — プロトコル実装の事実台帳（行番号つき構造記述）。seed 数値をほぼ含まない
  （victim ID の `eris-stress-victim:${seed}:${i}` は仕様記述で実測値ではない）

## 6. `report/ascon-operator-question-gmx-flow.md`

- [STALE] — `flow-gmx:uninformed` の gas 枯渇は informed-flow#1414 × 45k blocks の観測。
  質問内容（背景フロー停止の事実）は構造的事象として有効だが「~95%」の頻度は旧導出 run の観測

## 7. 追加再計測（#31 後続、merged tree `a4393b4`）

当初「スコープ外」としていた分を追加計測。**注意: ON−OFF 差は双子 jitter（27 pairwise 観測最大 |ΔP| 3,332、§7.6）の帯内が多く、
1 seed の符号だけではモジュール優劣を断定できない**（§2 の複製実行が示す通り）。

### 7.1 Ablation 双子（`measurements/ablation-merged-v3.json`（最新、推奨）/ `-v2.json` / `ablation-merged.json`（v1、confound 込み）、10 体、360 blocks、frozen）

ΔP = OFF 双子 − ON（正 = モジュールが P を下げた）:

**v1/v2 の nored 列には stranding confound あり**: `ASCON_REDEMPTION=0` が redeem 以外の出口も止めていた。
- v1: proceeds unwind（清算/SP で得た WETH を売る leg）も停止 → WETH proceeds が滞留
- v2: unwind は分離済みだが、eUSD の premium 売却 leg（pool が par 以上で引き取る市場 swap。
  償還ではない）が残りの gate 内にあり、SP 引き出し等で得た eUSD が premium 時にも滞留

agent 側を再度修正（unwind + eUSD premium 売却を常時実行に分離、`ASCON_REDEMPTION` は
protocol redeem leg と discount-buy のみをゲート）し、6 regime/seed を再計測 → `ablation-merged-v3.json`。

ΔP = OFF 双子 − ON（正 = モジュールが P を下げた）。下表は **v3**（unwind + eUSD premium 出口の両方を
分離した真の twin 差。v1/v2 は滞留 confound 込みとして残す）:

| regime#seed | nored | noliq | nosp | nodef | noatomic | hedge-nored | hedge-noatomic |
|---|---:|---:|---:|---:|---:|---:|---:|
| cdp#101 | +723 | +784 | +1,577 | +51 | +203 | +2,458 | +1,375 |
| cdp#1414 | +1,024 | −227 | +1,502 | +993 | +64 | +221 | −1,478 |
| cdp#3030 | −2,086 | −2,350 | −1,309 | −2,306 | −3,413 | +307 | +116 |
| lending#101 | +127 | +2,521 | +1,589 | +119 | +3,110 | −2,639 | −1,626 |
| lending#1414 | +593 | +510 | +80 | +979 | −161 | +174 | −40 |
| depeg-persist#101 | −120 | +153 | +500 | −29 | −120 | −215 | −214 |

読みどころ（v3）:
- **v2 で「hedge の redeem leg は cdp で一貫正寄与」と読んだ結論は反転**: v3 では hedge-nored が
  cdp 3/3 seed で +221〜+2,458（OFF が良い）。v2 の正寄与は、償還 OFF 側が稼いだ eUSD を
  premium で売れず滞留させていた artifact だった（v3 では nored の liquitySwapEusd 発火が
  cdp 各 run で 1-2 → 2-6 回に増加）。lending 系では eUSD が常時割引状態で premium 出口が
  発火せず（swapEusd 0）、v2→v3 での差分変動（nored −3,532→+127 等）は主に市場相互作用
  jitter（noop P は 6/6 run で bit 一致 = 環境・スケジュールの決定性は維持）。
- **v2 の「lending で redemption/SP/atomic OFF が帯域超え一斉悪化」も成立しない**: v3 では
  nored +127/+593、nosp +1,589/+80、noatomic +3,110/−161 と符号が散り、jitter 帯内に収まる。
- 生き残った一貫シグナルは **hedge の cdp で redeem loop 全体が弱い負寄与**（3/3 seed で
  OFF 側優位、ただし +221 の run は帯域内）— 償還手数料 + slippage + gas が discount-buy
  の gross を上回る局面。arb では符号が散るため regime/agent 依存と読む。
- T スコアは noop が baseline として母集団外の 9 体で計算（v2 と同じ母集団。v1 のみ noop 込み 10 体）。
  P/alpha は母集団定義に依存しないので無影響。
- depeg-persist#101 の noop +322.08 は pre-merge と一致したが、これは導出不変の証明ではない —
  depeg-persist は rampBlocks/holdBlocks/magnitude が区間抽選（`usesVariation` = true）なので
  merged tree では seed 導出が変わっている。一致の理由は noop の mark が DAI depeg 抽選を載せない
  （calm#101 と同じ +322.08 のベースライン値）だけ。merged tree の実抽選は magnitude 0.483 /
  ramp 10 / hold 30 / start 174（`sweep-b-merged.json` の drawn_events）。

### 7.2 Aging-lite（`measurements/aging-lite-merged.json`、1440 blocks ×4、seed 1414）

45k 再実行はセッション内では不可のため縮小 soak。全 4 ランで revert 0 / decide timeout 0 /
エラー 0、module 発火（curve/balancer swap、bundle、liquity、GMX）を確認 — 衛生主張は merged tree でも維持。
alpha 絶対値は今回の縮小 soak では採取せず（JSON の alphaUsdc は 0）、衛生（revert/timeout/エラー/発火）のみの確認に留める（45k の置き換えではない）。

### 7.3 Sweep A（`measurements/sweep-a-merged.json`、11 runs、child cff5ac55、fp f288108b）

calm/cex-drift/informed-flow/whale ×101,202 + informed-flow 3030/4040/2020。arb/hedge とも alpha 正が全般
（calm#202 の arb alpha −33 が唯一の負; その run の T 40.7 vs noop 45.4 は noop 含む母集団での値 — §7.7 末尾の既知差異を参照）。whale alpha が +7,158/+3,386 と旧 +2,203/+3,324
より大きい — 新スケジュールは 1 run に whale event 3-5 回を引く。AtomicRedeem 無条件 deploy の旧所見は
upstream 側で `buyEdge > 0` ゲート済み（子セッションの run ログ集計で 11 ランとも deploy 0 — JSON には deploy カウンタなし）。

### 7.4 Sweep B（`measurements/sweep-b-merged.json`、9 runs、child 6082a057、fp b15a8d99）

lending/crash/depeg/vuln ×101,202 + depeg-persist#101。**全 9 ランで own-tx revert 0**
（旧 sweep の lending revert 45×4 は seed 101/202 では観測されず）。ただし「解消」とは断定しない —
lending-incident#1515 では arb/hedge 各 1 回の revert が出ている（§7.7）し、revert の有無自体が
実行 jitter で反転しうる（§7.6: 同一 seed の lending#101 でも実行ごとに revert 0↔3 が揺れた）。
alpha は lending +6,707/+3,622 arb/hedge、crash +5,446/+4,650、vuln +456〜+796（旧 +308/+463 より大）、
depeg#202 のみ hedge が noop 負け（−53）。AtomicRedeem deploy 0 回（子セッションの run ログ集計、lazy 化済み、DAI depeg には不発で正しい）。

### 7.5 TCA 拡張（`tca/lending-incident-101.md`、`tca/crash-101.md` + trades.json、child afe4f55b、fp bfd32344）

lending#101: arb α3,540/tca_net 4,520、hedge α4,443/tca_net 4,423、recon Δ3。victim 清算を 1:1 分割、
gap(GMX) +1,812 hedge/+777 arb、defense-sell 1,818 が arb 最大グループ。
crash#101: arb α4,842/tca_net 8,079、hedge α5,809/tca_net 9,161、recon Δ3/5。gap+defense+venue-arb のみ発火、
revert 0（arb は pre-send 拒否 4）。recon は全 run ≤5 USDC。

※ `tca_net` は約定ブロック fair 建ての tx 集計 − gas（tca.py の `realized − gas` 勘定。
決定時 fair は別列の `delay` に入る）で、run の `netPnlUsdc`（ポジション終端 mark を含む損益）
とは別指標（lending: arb 3,577 / hedge 4,481、crash: arb 4,892 / hedge 5,860）。比較・引用は
tca_net で揃えること。

出自メモ: 2 レポートで先頭付近の tx hash が一致する（16 件、lending 側が一貫して +11 ブロック後）。
同一 seed 101 のフローが異なるイベントスケジュール下で同内容の tx を再生したもので、trades.json の
使い回しではない（regime 後半の取引・集計は両者で異なる）。

### 7.6 Jitter 帯域拡張（`jitter-band-merged-2.json`（本セッション）+ `jitter-band-merged-3.json`（child daa53d9d））

追加 6 レジーム/シード × 3 体双子 = 18 pairwise 追加（計 27）。**観測最大 |ΔP| = 3,332 / |Δα| = 3,359
（ともに crash#101、本セッション）**;child 側最大は spike#101 の |Δα| 2,532。帯域推定は
|Δα| 1,751 / |ΔP| 1,755（9 pairwise）→ |ΔP| 3,332 / |Δα| 3,359（27 pairwise）に拡大
（「縮小していない」に加え拡大方向も観測）。初発散は全レジームで同一形状: 1 体だけが 140.9bps の
一過性 curve gap を 1 ラウンド早く捉える。同一ロスター・同一 seed の lending#101 でも
sweep-B 実行は own-tx revert 0、TCA 拡張の実行は arb revert 3 + presend 拒否 1 — jitter は
P 差だけでなく revert の有無まで反転させる。

### 7.7 Sweep seeds 1414/1515（`sweep-s1414-1515-merged.json`、16 runs、child 3bdf4494、fp 57ff5f05）

全 8 レジーム ×1414/1515 完走。seed 1414 は arb/hedge alpha が全レジームで正
（最大級は lending +5,398/+5,917 と whale +5,252/+4,442）。seed 1515 は calm/cex-drift/informed-flow/depeg で
arb の P−noop が負〜微細（−136〜+151）に潰れる一方、whale +5,229/+6,349 と crash +3,115/+1,724 は
依然正 — **seed 1515 の良化なし系レジームは alpha が潰れる一方、ストレス系は残る**という非対称性が
merged tree で観測される。revert は 15/16 run で 0（lending-incident#1515 で arb/hedge 各 1 回ずつ発火）。

**計測ロスターの既知差異**: 追加計測のロスター（ablation/aging/sweep-snapshot/jitter-band/tca）は
noop に `baseline: true` を付けていなかったため、JSON 内の T 値は noop を含む母集団で計算されており
本番規約（baseline は母集団外）と異なる。P/alpha は母集団定義に依存しないので無影響。ロスターは修正済みで、
本 PR 内の T 引用（§7.3 の T 40.7/45.4 等）は旧母集団での値として読むこと。

## 再計測のスコープ外（残余・明示）

- 45k-block aging の alpha 絶対値（7.2 の縮小 soak で代替）
- 12 regime × 13 agents の standings 順位表（旧ロスター全体の再現は対象外）
- EV floor / docker 既定 / peg 120bps 等、今回のロスターで非対象の数値

これらを提出レポートに転記する際は「PR #30 以前のスケジュールで取得、絶対値は参考値」と断ること。

## 8. Round 2 再ベースライン（merge `242b94c`、KeyedRng + 1 ETH）

全パッケージ `--agent-sandbox process` / `--seconds 0` / regime 既定 360 blocks（aging のみ別）。
ローカル直列実行（2 cores、実行順ジッター対策）+ 45k aging は子セッション 6 本並列。

| pkg | 出力ファイル | 行列 | 状態 |
|---|---|---|---|
| sweep-a | `measurements/sweep-a-rng.json` | calm/cex-drift/informed-flow/whale ×101,202 + informed-flow 3030/4040/2020（11） | 完了（11/11 rc=0） |
| sweep-b | `measurements/sweep-b-rng.json` | lending/crash/depeg/vuln ×101,202 + depeg-persist#101（9） | 完了（9/9 rc=0） |
| sweep-1414 | `measurements/sweep-1414-rng.json` | 全 8 レジーム ×1414/1515（16） | 完了（16/16 rc=0） |
| ablation | `measurements/ablation-rng.json` | cdp 101/1414/3030 + lending 101/1414 + depeg-persist 101（6 × 10 体） | 完了（6/6 rc=0） |
| gap | `measurements/gap-rng.json` | crash/cdp/lending/spike/calm #101 + cdp/lending replicate（7） | 完了（7/7 rc=0） |
| jitter | `measurements/jitter-rng.json` | crash/lending/cdp1414/whale/cex-drift/spike/cdp101/calm ×3 体（8） | 完了（8/8 rc=0） |
| evfloor | `measurements/evfloor-rng.json` | calm/whale/cex-drift ×101,202（6） | 完了（6/6 rc=0） |
| sp-validate | `measurements/sp-validate-rng.json` | cdp#101 ×1 | 完了（rc=0） |
| standings | `measurements/standings-rng.json` | depeg/depeg-persist/vuln/spike/cdp/launch/depeg-eusd ×1414,1515 × ascon-dev 14 体（14） | 完了（14/14 rc=0） |
| aging-lite | `measurements/aging-lite-rng.json` | cdp/informed-flow/crash/lending #1414 ×1440（4） | 完了（4/4 rc=0。1440 ブロック run は alpha 未算出、P/netPnl のみ） |
| aging-45k | `measurements/aging45k-<regime>-rng.json` | cdp/lending/depeg-eusd/crash/calm/informed-flow #1414 ×45k、子セッション | **完了（6/6 全完走・agent revert 0）**: depeg-eusd（arb +3,085 T60 / hedge +1,564 T40）・calm（arb +3,205 / **hedge +4,218 T60**）・cdp（arb +5,194 / **hedge +8,345**）・crash（arb +361 T40 / **hedge +1,436 T60**）・lending（arb +3,687 T40 / **hedge +8,568 T60**）・informed-flow（arb +633 T40 / **hedge +1,361 T60**）。α 未算出（45k sweep 上限超過）、hedge が 5/6 レジームで逆転優位 |
| TCA | `report/tca/{cdp-incident-101,lending-incident-101,crash-101}.{md,trades.json}` | 3 runs `--keep-anvil` + tca.py | 完了（3/3 rc=0、再生成済み） |
| docker-parity | `measurements/docker-parity-rng.json` | docker-default × calm#101 + lending#1414（docker sandbox） | 完了（再測 2/2 rc=0、4 体全起動。calm α: venue +261 > hedge +56 > arb −44;lending α: hedge +4,858 > arb +2,612 > venue +758） |
| stability-2020 | `measurements/stability-rng.json` | `--scenarios` 行列 4 レジーム @2020、`--agent-state-root` | 完了（matrix rc=0、4 シナリオ全完走） |

Round 2 全パッケージ完了: aging-45k 6/6 到着（全 45,000 blocks 完走）。**JSON schema は子セッション間で不統一**: 異常メモの位置が `runs[0].anomalies`（crash/informed-flow）/ `runs[0].anomaly_notes`（calm）/ ファイル直下 `anomalies`（eusd/lending）で分かれ、submit 失敗のフィールド名も `submitFailedPresend`/`submitFailedCount`/`submitFailed` と混在（環境カウンタも calm/informed のみ）。読む側はファイルごとの構造を確認すること。到着済み 6 本 — depeg-persist-eusd#1414（atomicFires ~13.9k/agent がほぼ全て pre-send "Slippage" 拒否 — hedge 13,952/13,952 全拒否、arb 13,948/13,952 で残り 4 件が on-chain 着地・SP 不発・persist depeg 平均回帰 243→209bps）、calm#1414（hedge +4,218 > arb +3,205、no_arb_warning ×3,267・単 leg ~689bps）、cdp-incident#1414（hedge +8,345 > arb +5,194、hedge の AtomicRedeem 1 発射）、crash#1414（hedge +1,436 > arb +361、**flow-gmx:uninformed が gas 枯渇** = 全 31,750 submit_failed がこの wallet の gmxIncrease — 360 ブロック向け gas budget が 45k で枯渇、run の ~87% で GMX uninformed flow 不在。upstream の長時間運用上の注意）、lending-incident#1414（hedge +8,568 > arb +3,687、同じく flow-gmx gas 枯渇 31,733・特殊モジュール全不発）、informed-flow#1414（hedge +1,361 > arb +633、flow-gmx 枯渇 32,002・no_arb ×1,849 で ~86-140bps の持続乖離が全 run 散在）。gmx flow 枯渇は calm/crash/lending/informed-flow の **4 run で再現**、hedge 優位は 5/6 レジーム（eusd のみ arb 優位）。詳細は `ascon-new-edges.md` Round 2 観測メモ 7-8）。
§1〜§7 の各行は上表のファイル参照で更新済み。Round-1（merged tree）の詳細叙述は歴史記録として保持。

### 検証パッケージ（Round 2 追試、2026-09-30〜）

aging-45k の 2 大所見 — (a) hedge>arb 逆転（5/6、ただし帯域超は lending のみ）と (b) no_arb
警告帯の未収穫 — の複製性・執行性を子セッションで検証。

| pkg | file | matrix | status |
|---|---|---|---|
| verify-hedge-rev | `measurements/verify-hedge-rev-{lending,calm}-1515-rng.json` | lending/calm #1515 ×45k、子セッション ×2 | **完了（2/2）**: 45k/#1515 でも hedge>arb の順位は両レジームで複製 — calm hedge α +601.96 > arb +487.81（Δ +114.15、noop +416.64）、lending hedge α +2,965.98 > arb +2,586.99（Δ +378.99、noop −1,155.81。全 agent revert 0・arb は pre-send 拒否 1 件）。**ただし Δ は ~4.8k twin 帯域の遥か内側** — #1414 の lending +4,881 超過は実行順ジッターと確定。flow-gmx:uninformed 枯渇も両 run で再現（32,219 / 32,016 件）。#3030 matrix と併せ「hedge 優位はホライズン・seed 依存で戦略帰属不可」= 検証クローズ |
| verify-hedge-matrix | `measurements/verify-hedge-matrix-3030-rng.json` | calm/cdp/lending #3030 ×10k、子セッション | **完了（3/3）**: 10k/#3030 では hedge>arb が一般化しない — cdp は arb 優位（+5,928 vs +3,794、T 60 vs 40）、calm/lending は符号一致だが差分は 45k 比 5.5-7.3%（+73.6/+1,013・+266/+4,881）。45k/#1414 の逆転はホライズン・seed 依存 |
| verify-noarb-band-残レジーム | `measurements/verify-noarb-band-<regime>-1414-rng.json` | cdp-incident/lending-incident/launch/vuln/spike/whale/depeg-persist-eusd #1414 ×10k、同一 band-taker ロスター（workflow `wfr-8dc36350c1054568aecec282e7cf6865` + 子セッション） | **完了（7/7）・全レジームで帯が real edge**（band-taker α 全て T60）: cdp-incident +14,303（arb +5,371・noop −222、往復 2,316、警告 184）、launch +10,031（arb +861・noop +202、往復 2,078、警告 131 — LT00-02 トークンは uniswap-only で帯対象外、全取引 WETH/WBTC）、spike +13,449（arb +234・noop +3,016、往復 2,127、警告 158、revert 6）、whale +13,060（arb +4,949・noop +202、往復 2,042、警告 150、revert 3、blocksProcessed 10,002）、depeg-persist-eusd +12,966（arb +1,947・noop +202、往復 1,972/1,993、警告 148、revert 4）、vuln +12,121（arb +1,905・noop +202、往復 2,174/2,184、警告 171、revert 4 — vuln pool は band-taker の探索対象外で全て arb 側の取引）、lending-incident +13,889（arb +3,781・noop −242、bundle 試行 1,871/完往復 1,303・片腿 63・両腿不発 505、警告 137、revert 7 — **WETH 売り腿の在庫枯渇で後半の帯を逃した分 + pre-send 拒否 1,089/3,774 legs が他レジーム比で多い**;34 件の警告は 50.8-59.9bps で taker の 60bps 床未満）。警告は全レジームで band-taker 初回 fill 後のみ発火 = 2k キャップ超の帯（lending は在庫枯渇も要因）。launch/spike/whale/vuln/lending で flow-gmx gas 枯渇 ~65-76% 再現。JSON の `agents` 配置が run 内/ファイル直下で揺れ（スキーマ drift 継続）。拡張計測（cex-drift#1414・calm#1515・cdp#3030・variants・E8）は別行 |
| verify-noarb-band-拡張 | `measurements/verify-noarb-band-{cex-drift-1414,calm-1515,cdp-incident-3030}-rng.json`、`verify-noarb-band-variants-1414-rng.json`、`verify-e8-depeg-1414-rng.json`、`verify-e1-recovery-1414-rng.json` | cex-drift#1414・calm#1515・cdp#3030（coverage+seed ローテ）・band variants（10k キャップ/負け取引フィルタ、calm#1414）・E8 depeg-redeemer・E1 recovery-taker（実装+計測） | **完了（6/6）**: calm#1515 = α +14,062（arb +540・noop −301、往復 2,131、警告 167≈#1414 の 4.4 倍、revert 3）→ **帯 edge は seed 非依存を確認**。cex-drift#1414 = α **+13,620**（T60、arb +2,577・noop −778、往復 2,036 = 2,016 両腿+10 dup-4-leg+10 片腿、警告 160（114>60bps、WETH 136/WBTC 24、最大 80 連続）、revert 4+pre-send 10、arb rev0+拒否1）→ **11/11 計測レジームで real edge**。cexDrift 4/4 イベント観測・警告 window 105/109 に band-taker bundle あり・≥20 連続 window 43 は全て帯再開 = 帯の再開速度 > probe 採り切り速度。anomaly: gmx flow 枯渇 ~68%（b3584〜、cdp と同型）、**duplicate submission 10 件（calm#1515 に続き再現 — band-taker 送信側の再現性 anomaly）**、片腿 10 件（9x uniswap 拒否）。cdp-incident#3030 = α **+13,665**（T60、arb +6,704・noop −1,742、往復 2,278/提出 2,303・片腿 25、警告 188・全て初回 fill 後・最大連続 90 blocks WETH、revert 5+拒否 14）→ **seed ローテ 2 点目も成立（2 seed × 2 regime で帯は不変）**。dup submission 10 件（3 run 連続 = calm#1515 17・cex-drift 10・cdp#3030 10 — band-taker 送信経路の再現性バグとして要修正対象（本 PR で obs.blockNumber dedupe 追加・修正済み — intervalMs tick の同一 observation 再発火が原因））、終端 mempool pending 1 件、gmx 枯渇 5,781 件再現。**E8 depeg-redeemer（depeg-persist-eusd#1414）到着**: 新 agent `example/agents/depeg-redeemer/`（AtomicRedeem 流用・契約変更不要、ladder argmax が $3.5k/tx に pin）で **α +148.67（T40）** — arb α +2,496（T60、atomicRedeem 39 fires 全て pre-send 拒否・0 着地）。**dislocation は採れるが agent 規模では薄い**: 着地 6 件・償還 21,483 eUSD（注入 67.8k の ~1/3）— **Liquity fee ratchet がゲート**（各 ~$3.5k redeem が baseRate を ~52bps 上げ 50→347bps peak、窓は pool discount が ratchet を上回る時のみ再開）。**副発見**: redemption が ~1.3-3.3% の stale oracle で ETH を払う（implied 2815-2943 vs 実勢 2910-2989）→ 名目 edge <0 でも quoted positive になる 2 層目の edge。depeg は persist 下でも ambient re-peg で 282→145bps に減衰。redeemer 14 fires→6 landed・on-chain revert 4・pre-send veto 4。**E1 recovery-taker（crash#1414）到着 — spot 版は棄却寄り**: 新 agent `example/agents/recovery-taker/`（IDLE→ARMED→HOLDING、≥800bps/≤5b 下落 + |Δfair|<50bps×2 で発火、25% USDC サイズ）が drawn crash 2/2 に正しく発火（entry hold+4/+2、exit 両方 decay-end、missed 0、revert 0）したが **α −203.41（T40）** vs arb +8,308（T60）・noop −4,264 — **venue-lag が支配**: hold-entry の executable buy quote が crashed fair より ~17-21% 高い（2,936.77 vs 2,501.55 / 2,668.52 vs 2,212.64）= dip 買いは回復ではなくラグを支払う（trades est −109.28/+5.01）。残課題: GMX long leg・quote-vs-fair フィルタ・他 seed。**band-taker variants（calm#1414 ×2 run）到着・拡張計測クローズ**: `band-taker-wide`（notional 2k→10k・probe 0.1→0.5 base）α +19,166.58（T60、1,010 bundle・警告 39 全て初回 fill 後）vs baseline +17,301.57 = +1,865 は ~4.8k jitter 帯域内で確定不能（10k キャップでも帯は残存）。`band-taker-filter`（≥2 連続観測の持続性フィルタ）α +11,175.39（T60、bundle 逆増 1,863・警告 181・勝率 96.4% は excess-vs-noop interval ベースで raw interval 負け率 ~47.6% = whipsaw 残存）= −6,126 で jitter 超の悪化 → **棄却（実態は参入 1 obs 遅延＋持続帯への再発火で margin 薄化）**。6/6 全到着・拡張計測完了（※variants 子ブランチには禁止領域の docs/spec/11-invariants.md 誤コミットが混入 — 集約ブランチには取り込まず anomaly として記録） |
| verify-noarb-band | `measurements/verify-noarb-band-1414-rng.json` | calm/crash/informed #1414 ×10k、band-taker（新規 agent、同 PR 同梱）vs ascon-arb vs noop | **完了（3/3）**: **帯は real edge** — band-taker α +17,302/+17,235/+18,562（全 T60、submit 1,048-1,104/run・完往復 1,041-1,098 + 片腿 6-7、revert 1-5）。警告は 31-38/run に激減（45k の 1,849-3,267 比で生件数 ~1/60〜1/86 — ただし run 長が 4.5 倍異なる。ブロック率では ~3.4 vs ~41-73 件/1k blocks ≈ **~1/13-1/19** — 未成熟帯を 10 ブロック前に刈るため）。残余警告は全て初回 fill 後 = 2,000 USDC キャップ超の帯。JSON の `drawn_events` は null、カウンタは `environment_counters`/`notable_event_counts` に分離（スキーマ揺れ）。※agent は計測後に改良済み（sell レッグが残余 base を sweep・往復サイズを 0.1 base probe notional に上限化 — Devin Review 対応）のため再計測では数値が変わり得る |

### Round 2 主な結果（2026-09-29、91 run 完走）

- **スケジュール決定性 ✓ / 結果非決定性**: replicate で引かれた `stress_schedule` event 列は一致。
  しかし結果は ±3-5k 乖離（lending#101 gap 寄与 +5,067→−2,771 の**符号反転**）。
  3 体 twin の run 内 spread 観測最大 |Δα| ≈ **4,780**（spike#101）→ 帯域 ~4.8k に拡大
  （Round 1 の 3.4k から。サンプル最大値であって上界ではない）。
- **1 ETH funding**: basket ≈ 1 ETH + 8 WETH + 25,000 USDC + 0.4 WBTC（≈76k USDC）。
  P 絶対値は縮小、noop P は −144〜−1,973（basket β drift）。全 run 完走・decide timeout 0・
  早期終了 0 — gas 枯渇懸念は解消。own-tx revert は計 322（incident/攻撃系と standings
  ロスターに集中、ascon/baseline 双方に 1-12 件の戦略拒否）。`scoring_unpriced_holdings` は
  8 run で 1 件ずつ発火（7/8 が cdp-incident）。
- **EV floor（`EV_MIN_USD=$50`）非対称**: floor=0 双子との差 — whale −4,900/−5,960
  （floor ON が優位）、cex-drift +1,230/+130、calm ±200。6 run 計 ~+9.6k で floor ON が有利。
- **standings**: noop が launch#1414/1515・depeg-persist-eusd#1414/1515 で全 agent 中 T 最大（4/14。
  baseline は T 母集団外の参照値）。
  残りは noliq/nodef/loose/pegdeep/frozen が regime ごとに分散して勝つ。
- **ablation 双子差（Round 2）**: 符号が散る（例 arb-nosp +2,366@lending#101 / −1,711@cdp#1414、
  arb-noatomic −2,275〜+1,488）。~4.8k 帯域内で **1 seed ではモジュール帰属が不能**。
- **sp-validate**: cdp#101 nosp α10,199 vs arb α6,016（OFF +4.2k 優位の単発観測、帯域内）。
- **stability-2020 matrix**: noop P −211/−1,973/−361/−891（calm/crash/drift/lending）。
  arb α +279/+4,340/+1,604/+3,598、hedge +514/+5,498/+1,355/+4,144。
- **sweep-a/b（α）**: arb は全 regime で正（calm +91〜+733、drift +2.2-2.3k、informed +0.1-2.0k、
  whale +6.0-7.6k、crash +1.3-5.1k、depeg +0.6-1.0k、depeg-persist +0.9k、lending +1.9-7.8k、
  vuln +0.8k）。hedge も概ね正（lending +4.9-5.6k、crash +1.8-5.6k）。
