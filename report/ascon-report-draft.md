# ASCON レポート track 素材（ドラフト）

計測方法論と現時点の成果の整理。提出用レポートの骨組み。

> ⚠️ **seed 再ベースライン状況（Round 2）**: merge `242b94c`（upstream `f816d7c`）でシナリオ乱数が
> ADR 0027 KeyedRng（HMAC-SHA256）に移行し、`funding.ethWei` が 100→**1 ETH** に変更。
> 同一 `--seed` の realization は全て変わるため、本文中の seed 別絶対値は **「merge `242b94c`
> 以前のスケジュール・資金で取得した参考値」**として読むこと。Round 2 の新規正準値は
> `measurements/*-rng.json`（全 91 run）にあり、末尾の **「Round 2 再ベースライン結果」節**に
> 要約を置く。どの数値が Round 2 で更新済み / 旧値のままかは
> `measurements/seed-rebaseline-inventory.md` を参照（§8 に Round 2 結果サマリ）。
> **Round 2 の重要 caveat**: 同一 seed の replicate で引かれたスケジュール event 列が一致しても結果は
> ±3-5k 乖離する（実行順ジッター由来）。1 run の twin spread 観測最大 |Δα| ≈ 4,780 →
> **単 seed の数値差・順位・モジュール帰属は ~4.8k の帯域内では判断不能**。

## 計測基盤の確立

- **env 配信の落とし穴を発見・回避**: docker サンドボックスは `infra/docker-agent/run-agent.sh` が `ERIS_*` のみ転送するため、`ASCON_*` env は届かない。全 ablation 双子が同一コードで動いていた → `--agent-sandbox process` で真の効果を測定（env 到達を noliq=清算 0 回で実証）
- **実行順ジッターの定量化**: 同一コードの双子エージェントでも単一シナリオで alpha 差が出る → 単発差は seed 複数平均でのみ判定。clone 対照（同値 env 双子）でピン留めの正当性も検証。merged tree でも再計測・拡張: 3 体 clone（ascon-arb/twin-b/twin-c）× 9 レジーム/シードの 27 pairwise で観測最大 |ΔP| = 3,332 USDC / |Δalpha| = 3,359（`measurements/jitter-band-merged{,-2,-3}.json`）。**Round 2（KeyedRng 下）では 1 run 内の 3 体 twin spread で観測最大 |Δα| ≈ 4,780（spike#101）、|Δα| 4,329（lending#101）→ 帯域は ~4.8k に拡大**（`measurements/jitter-rng.json`、8 レジーム）。**これは標本の観測最大であって「帯域」ではない** — 標本を増やすほど上限は伸びる。発散は 2 ブロック目（r1218、SP 預託額の 0.2% 差）から始まり、calm では EV floor 上下の binary 分岐（r1249: arb のみ curveSwap 執行）まで出る。Round 2 ではさらに **同一 seed replicate で引かれた stress event 列が一致するにもかかわらず結果が ±3-5k 乖離**することを確認（非決定性は実行経路由来 — KeyedRng は引かれるイベント列を固定するが実行順は固定しない。lending#101 は runStartBlock まで同一で乖離 → 実行順ジッターを直接確認。cdp#101 は event 列が一致したまま runStartBlock が 1192/1194 に揺れた）
- **双子 ablation 体系**: `ascon-{loose,pegdeep,nodef,olddef,nored,noliq,oldcfg,hedge}` で各ノブを独立に ON/OFF、全て frozen（`ERIS_AGENT_FROZEN`）で改訂ループを排除してルールの効果だけを測定

## モジュール寄与（post-fix、process sandbox 実測）

| モジュール | 発火レジーム | 効果 |
|---|---|---|
| eUSD 償還ループ | cdp-incident のみ（redDiscount 615bps 観測） | +1,095〜+1,603 α（+18〜20T）。depeg は DAI を売るため不発 = 担当外 |
| Aave 清算 | lending-incident / cdp-incident | noliq は cdp#1414 で −2,179 α（壊滅）vs frozen +117 — 強い正寄与 |
| crash 防御（−400bps/12blk） | crash / cdp-incident | ON/OFF はほぼ中立〜微プラス。−150bps 浅型は recalibration-b で全 6 シナリオ劣化（旧 −400 が +816/T64.7 vs 新 −254/T43.4）→ 深い閾値が正解 |
| EV フロア（$50） | benign 系 | 撤廃は ablation-param で +300α 見えたが別 seed セットで全敗 — レジーム依存ノイズと判定し不採用 |
| peg モジュール（DAI/市場 stable） | depeg/depeg-persist | 深い peg 買い（120bps）が 60bps に勝つ（公開セット計測） |

## 主要なバグ修正（競技コード品質）

- **償還 unwind の churn**（PR #7）: unwind が「ベースライン超過 WETH 全量」を売り、裁定在庫を往復させ fee+slippage で全レジーム出血。proceeds 帰属カウンタ（`pendingProceedsWeth`）で償還/清算由来のみに限定 → nored の偽優位 6/6→+1,186 が 4/6・+870（単発由来）に縮小
- **単位バグ**: `usdWeiToWethWei` の乗数 1e18→1e6（推定量 1e12 倍過大）
- **close factor 未考慮**: 清算収益推定を Aave close factor（hf<0.95→100%、以上→50%）でキャップ

## 提出構成

- **枠 1 `ascon-arb`（本命）**: 裁定コア + 防御 ON + 償還 + 清算。`kind: improve`
- **枠 2 `ascon-hedge`（相補）**: 同一コア + 防御 OFF 焼き込み。非 crash レジームで上振れ、crash は本命がカバー。合計スコアの max() 採用と相性良好
- env は bundle に入らないため全既定値をコード焼き込み。両エントリ selftest PASS・bundle 生成済み

## LLM 改訂ループの観察

- **これまでの全計測で改訂は一度も実行されていなかった**: 全 run の llm.jsonl を走査したところ全件 `ollama chat failed: 401`（API キー未設定の既定 Ollama Cloud 経路）。つまり過去の「live vs frozen」差は改訂品質ではなく呼出オーバーヘッド+実行順ジッター（子セッション側も同じく全 65 件 401 を確認）
- **ローカル ollama で改訂パイプラインを初めて実動作させた**: 2 vCPU の箱に ollama 0.34.2 + qwen2.5-coder 系を立てて検証。判明した障害と対応:
  - `num_ctx` 未指定だと既定 4096 に prompt（system+context で ~17K tokens）が truncate され、モデルは出力形式指定を見ずにゴミ JSON を返していた → `num_ctx=32768` を Modelfile で焼いた専用モデルで解消
  - qwen2.5-coder:3b は prompt 処理だけで ~9 分（~33 tok/s、CPU 推論）でタイムアウト圏外 → **1.5b が最小の実用モデル**（呼出 ~3-5 分/回、`{notes, executorTs}` の有効 JSON を返せる）。0.5b でも `executorTs: null` の維持判断を 1 件受理（declined として記録）
- **パイプラインの安全性を実証**: 呼出が 60 ブロック周期で発火・全応答が parse → cheatcode 検査へ進む構造・invalid は全件 `rejected` で記録・戦略は無改訂で走り続ける。tiny モデルは executorTs にコードを書かず「維持」を選ぶのみ = live≡frozen がローカルでの上限
- **本番では運営の推論プロキシ（`ERIS_INFERENCE_BASE_URL`/`ERIS_INFERENCE_TOKEN`）経由で本物のモデルが走る** — ローカルで測れるのはここまで。提出側の lever は prompt.md の改訂方針の質

## 未検証レジーム sweep（unverified-c 完了: vuln/spike/launch/whale × 1414,1515）

- **ascon 系が standings 上位 9 位を独占**、参照勢は adaptive-arb 10 位が最高（venue-arb −9.7 α、multi-arb −583 α 最下位）
- vuln: 各 run で pool_created×11 + vulnerability_disclosed×11 が発火するも rug を狩る agent はなし — exploit 専用ロジックの余地は Hacker 判断待ち
- noliq がこのレジーム群で 1 位（清算モジュール無効が微プラス）— lending/cdp での強い正寄与とトレードオフ。全体では清算 ON が有利と維持
- oldcfg は whale で強いが spike で最下位 — レジーム依存を再確認（再較正却下と整合）

## 提出直前の最終検証（docker サンドボックス / 長時間稼働）

- **docker 既定サンドボックス（本番同等: ERIS_* のみ env 転送、env 一切無しロスター）**: calm / lending-incident × seed 1414 で 4/4 コンテナ正常起動・revert なし。焼き込み既定値のみで全モジュール動作。lending で清算が arb/hedge 双方で発火（各 2 件）。standings: hedge 59.87 > arb 52.84 > venue 50.85
- **長時間安定性（calm/crash/cex-drift/lending × seed 2020、`--agent-state-root` で状態持ち越し）**: decide timeout / worker crash / OOM ゼロ。alpha の構造的劣化なし（cex-drift の −13k は noop baseline も同水準のレジーム要因）。エポック跨ぎの状態リークなし。清算は lending で正常発火（victim 債務が 50% close で半減を確認）、calm で償還不発・crash で防御 exit として動作
- **改訂出力契約の明文化（PR #9 マージ済）**: prompt.md に executorTs の正確な契約を記載 — 素の JS decide 本体（TS 注釈/import/export 禁止）、whitelist sandbox に `Date`/`structuredClone`/`Promise` すら無い、module 束縛（定数・ヘルパー・状態）は改訂版に引き継がれない（`decide._state ??= {}` が唯一の持続手段で、任意の失敗でリセット）、`sized` 等 lib ヘルパーはインライン必須、minimal diff 指針。これらの記述が無いと本番では毎改訂が沈黙失敗し得た
- **phantom proceeds cap（PR #10）**: `pendingProceedsWeth` を emit 時に `min(従来+推定, 実測 surplus+推定)` で上限化 — redeem/清算 tx が revert した際の複利膨張を防止（unwind が裁定在庫を売る churn の残存経路を閉塞）

## 設計思想的な裏付け（外部記事との照合、2026-09-21）

- **Vitalik「Building index-tracking assets on top of options instead of debt」(ethresear.ch 25036 + X 告知）**: 清算ベースの合成資産＝リアルタイムオラクル依存・急激な cliff、オプション分割＝slow oracle のみ。我々の alpha 配分が同じ構造を裏付ける: **プロトコル規定の固定参照（eUSD の par 償還）を取る取引が最大の稼ぎ頭（+466 α 寄与）**で、市場価格同士の裁定はジッター支配。「遅い参照 vs リアルタイム市場」の乖離こそが安全な arb という主張と一致
- **同投稿の open question「リバランスのスリッページ耐性」**: 我々の churn 修正（PR #7/10）はこの問題の実例 — proceeds 帰属を厳密化してリバランス（unwind）のコストを構造的に抑えた
- **TradingKey ETH 市況（9/21）**: OI $34.3B・$2.5K 割れでの連鎖清算リスクは lending-incident レジームのモデル構造と一致。HF を「イベント」ではなく推移として追う先回りが有効であることを示唆
- **JPYC 二次流通プレミアム事件（FFF note / ChainAnalyzer / Pacific Meta）**: 「発行所の par ↔ 流通市場の乖離」は償還ループと同構造。実測の教訓と我々の設計の照合: (a) ヘッドライン乖離は小口 fills にしか付かず大口は薄い = pool-share cap + impact convexity が正しい設計、(b) 収束 8h の原因は corridor の細さ（発行上限・審査・在庫枯渇）= sim の `redRateBps` 逓増（5k 償還毎 ~100bps）と同型で「最初の償還が安い」競争設計の裏付け、(c) 「借りて売ればよかった」= プレミアム側の担保転がし発想（sim では aaveBorrow/liquityOpenTrove が相当）。この分析から見つけた未実装ギャップを実装: **Liquity Trove 清算モジュール**（200 eUSD gas comp + 0.5% 担保、資本不要、PR #12）+ **清算/償還経路の競合入札**（in-block は fee 降順オークション、winner-take-all、PR #13）
- **ひよっこ「オンチェーン分析入門」(note, 2021)**: 取引所 netflow・stablecoin mint→inflow・whale ratio・SOPR 等の実市場指標は閉じたシムに直接輸入不能（取引所入出金・holder cohorts が存在しない）。ただし核心的な区別 — **「単発 print vs 持続 netflow」** — は sim のレジーム対と 1:1 対応: `whale` レジーム（単発 25-60 WETH print → 乖離は戻る → fade が正解、我々の arb が拾う）vs `informed-flow` レジーム（`flowTrend` + `trendCorrelation=1` で全 venue が ~46 blk 同方向に lean → 乖離は venue-vs-fair で持続、「take a side instead of arbitraging the middle」と core が明記）。実測（seeds 3030/4040/2020）: 我々は 4-13 tx/run で厳選執行のみ、参照勢は 160-350 tx の薄利連打で 3 シード中 2 シード大敗。**「座る」がほぼ正解** — lean への join 反事実は gross +94〜211bps/窓だが往復摩擦を引くと net −$150〜+$750/run のレンジで期待値小（ramp 早期 in + decay 前 out の精密実装が前提）。乖離は方向を持続させるが振幅自体は大きくならない（窓内平均 |div| 34-55bps vs 窓外 40-43bps）。副次発見: 防御モジュールは持続 lean で誤発火しない（trig は fair の 12 観測リターンで乖離ではない）が、浅閾値 olddef（−150bps）は窓外の OU ノイズで誤発火 — 再較正却下と整合。あわせて「mint だけでなく inflow まで見る」は償還モジュールがイベントではなく venue 観測値（`redemptionEdgeBps`/`discountBps`）で発火する設計の裏付け

## 今後

- 9/23 公開予定: 攻撃許可対象リスト（Hacker 可否判断）、モデル一覧、付録 A
- 提出ウィンドウ 9/23-10/31、日あたり 5 回まで差し替え可

## 長時間エージング検証（45,000 blocks ≈ 25h/run × 6 トラック、2026-09-25〜26）

各ストレス・対照レジームで agent の長時間衛生と module 発火を計測（`--seconds 0` で wall-clock 予算を無効化 — 下の不発診断参照）。anvil OOM 対策として 10GB swap を追加済み。

**[旧値 — pre-`242b94c`（旧乱数・旧資金）の参考値。Round 2 正準値は末尾「aging-45k」節 = `measurements/aging45k-*-rng.json`]**

| トラック | 45k blocks の結果 |
|---|---|
| cdp-incident#1414 | AtomicRedeem flash 発火（18,049 USDC @868bps edge）・Liquity 清算×1・**agent tx 0 revert**・arb +9,127 / hedge +2,317 vs noop |
| lending-incident#1414 | HF 0.94 の victim-0/1 を両 agent が Aave 清算で捕捉成功 |
| depeg-persist-eusd#1414 | 償還 ×4 発火、ループ完走 |
| crash#1414 | DEFENSE_ON/OFF サイクルが正常動作（発火→解除→再発火） |
| calm#1414 | 対照群 — リーク・滞留・エラー累積すべて 0 |
| informed-flow#1414 | decide エラー・agent revert とも累積 0（背景 flow のみ 178/851k=0.021%）。arb +2,715 / hedge +3,292 vs noop（T 55.1 / 58.9）。モジュール衛生全項目クリーン、終端滞留 0 |

**全トラックで decide エラー・異常終了ゼロ** — 約 270k ブロック相当の連続稼働で agent プロセスの健全性を確認。

### Stability Pool underwrite（PR #25 マージ済み）の捕捉実測

- cdp-incident#101: 帯域内で eUSD を市場取得→SP 預託→breach icr 1.096 で burn を捕捉 — **預託者担保として arb +0.408 / hedge +0.533 WETH**、SP-off 双子（nosp）比 **+1,328 α**
- 設計上の重要局面: 償還↔清算の自己共食い（redeem が最安 icr trove を回復させ清算を消す）を rescue gate（icr<1.45 で償還抑制）で遮断し、抑制した eUSD を SP fuel に転用

### Revert サーキットブレーカー（PR #26 マージ済み）の実測

| 検証 | 結果 |
|---|---|
| 非回帰（既定 env、cdp#101 ×360） | `revertBreaker` 0 発火、全モジュール正常、alpha Δ+341（過去帯域内） |
| 強制発火（TRIP_RATE=0/MIN_SAMPLES=1/TICKS=1/COOLDOWN=30） | 初回解決 tx 後にラッチ、抑制中は exit のみ発行（WETH sell×9・SP withdraw・premium eUSD sell 全て mined success）、対照 agent は通常通り entry 継続 |
| kill switch（ASCON_REVERT_BREAKER=0 + 強制 hot） | 一度も発火せず全 entry 面が発火継続 |

## Sweep B 回帰（12 シナリオ × 13 agents、depeg/depeg-persist/vuln/spike/cdp-incident/launch × seeds 1414,1515）

- standings: ascon-loose 55.10 > arb-frozen 53.74 > noliq 52.52 > hedge 51.52 > nodef 51.45 > nored 50.79 > arb 50.04 > … > venue-arb 41.97
- **償還モジュールの発火領域を確定**: cdp-incident で redDiscount 615bps・liquityRedeem 実行（792 / 9,057 eUSD）→ nored 比 +1,603/+1,095 α（+18-20T）。depeg 系では redDiscountBps が全期間 0 で不発 — **depeg は DAI を売るので peg モジュールの領域、eUSD 償還の担当外**（設計どおり）

## レジーム分担の明確化（提出レポートの構成軸）

実測で裏付けられた、各 regime と担当エッジの対応:

| レジーム | 担当モジュール | 実測寄与 |
|---|---|---|
| cdp-incident | 償還 + SP underwrite + AtomicRedeem の三層 | +1,095〜+1,603 α（nored 比）、SP 捕捉 +1,328（nosp 比） |
| depeg / depeg-persist | peg モジュール（DAI 等の市場 stable） | 深い peg 買い 120bps が 60bps に優位（公開セット） |
| lending-incident | Aave 清算 | victim 清算成功、noliq は −2,179 α で壊滅 |
| crash / cdp | crash 防御（−400bps/12blk） | ON>OFF（frozen +659/+1,634 vs nodef −395/+1,051） |
| informed-flow | EV floor による厳選執行 | +2,715/+3,292 vs noop、薄利連打の参照勢を回避 |
| calm | 全モジュール沈黙 | リーク・誤発火 0 で摩擦損失なし |
| vuln | 検証済みプール捕捉 | 安全プール買い 3+5 件、rigged 回避 5+5 件、rug 損失 0 |

## 採点評価上の注意（seed 分散）

- **seed ごとに市場全体の mu が大きく異なる**: sweep B で #1414 は全シナリオ mu ≈ +2,800〜3,000（勝者市場）、#1515 は mu ≤ +354・多くが負（敗者市場）。同じ agent でも絶対 α が seed で数千単位で変わる
- よってレポート内の寄与記述は **絶対 α ではなく T 相対スコア（標準化偏差値）または ablation 双子差**で述べるのが正しい — 単発シードの alpha 差は実行順ジッター（merged tree 再計測の観測最大 |ΔP| ≈ 3,332 / |Δα| 3,359 USDC・27 pairwise ― サンプル最大で帯域の縮小・拡大の両方を主張しない、旧 ±3.6k と同様に単発値）と seed 分散で支配される
- 双子比較（nored/noliq/nosp/nodef との差分）は同一 run 内の相対値なので seed 分散をキャンセルできる。ただし **双子間の実行順ジッターは残る** — gap 双子（arb vs nogap）の差分を別 deploy で再実行したところ、レジームごとの arb−nogap 差が −1.2k〜+3.1k の幅でばらついた（v3 再計測の複製、詳細は `measurements/seed-rebaseline-inventory.md` §2）。双子差も「符号と桁」で読むべきで、±3.3k 規模（27 pairwise の観測最大）までの差は jitter 内の可能性がある

## Atomic eUSD redemption (PR #20, own2 measurement @98adf87 — wallet-capped sizing, pre-uncap-fix)

- Mechanism verified end-to-end: `deploy AtomicRedeem` r1228 → `contract live` r1229 on all 4 runs; flash fired only on cdp-incident (eUSD discount window), 0 fires on depeg (edge never reached; deploy gas ~$2 spent).
- Sizes ≈286–6,654 USDC/call at the OLD wallet-fraction cap; head cd6301c removes the balance term (marketCap only) — the measured alpha understates the merged version.
- **Zero reverts on the atomic path**; all flash txs ~700k gas success. `unpricedHoldings: []` and terminal eUSD=0 on every run — nothing stranded (profitTo sweep works; sequential `redeem eUSD` fully replaced, 0 occurrences).
- On/off delta (ON−OFF alphaUsdc): cdp#1414 arb **+771** / hedge −136; cdp#3030 arb **+1743** / hedge −280; depeg runs ± (no flash fired — pure jitter).
- Caveat: hedge's negative delta sits within the observed jitter range (pre-merge single observation ±3.6k; merged-tree re-measurement observed max |ΔP| 3,332 / |Δα| 3,359 over 27 pairwise — a sample max, not a bound — see measurements/jitter-band-merged{,-2,-3}.json), but cdp#3030 hedge-ON alpha 8.2 vs OFF 288.6 is worth a bigger-n check. Likely sibling competition: our two entries race the same redemption window; loser's tip is the only cost (bounded by competitiveBid ceiling).

### Confirmatory run at cd6301c (true uncap)

- Flash sizes: 286-6,654 → **12,482 / 17,788 USDC** per call — the wallet cap is gone; pool-share (~10% eUSD) + redemption capacity now bind. Fewer, larger calls (1-2/run vs 5-6).
- Zero reverts again; on cdp#3030 both agents fired the same 17,788 flash — arb's mined, hedge's was a **mempool drop (zero gas cost, no revert)**.
- ON−OFF deltas improved for arb: **+2,443 / +3,610** (was +771/+1,743 capped). hedge: +605 / −1,340 (loser side of a sibling race — window consumed before its fallback could fire).
- Pair totals (arb+hedge): ON **4,095 / 6,183** vs OFF **1,824 / 3,135** — the atomic pair captures ~2x even accounting for the losing twin. Since scoring adopts the better entry, sibling racing is acceptable; the winner captures strictly more.

## Regression sweeps on merged main @aec6bdb (2026-09-22, process sandbox, 12-regime coverage)

After vuln module + AtomicRedeem merges, full-regime regression on merged main. No decide errors, no atomic-path reverts anywhere.

### Sweep A (own2): calm / cex-drift / informed-flow / whale × seeds 101,202 — 8/8 clean

- No regressions: whale strongly favors ascon (frozen +2,203/+3,324 = best of all scenarios; arb +1,831/+2,372); calm near-zero; cex-drift positive but below scalp-heavy references (known structure).
- **Deploy-gas finding**: `deploy AtomicRedeem` (~982k gas ≈ $5-10/run) fires on every run even where no eUSD discount ever appears (calm/whale/informed-flow → 0 flashes). Improvement candidate: lazy deploy on first observed `buyEdge>0` — redemption windows persist tens of blocks, so a 1-2 block delay costs little vs $5-10/run across 10 of 12 regimes.

### Sweep B (own3): lending-incident / crash / depeg / vuln × seeds 101,202 — 8/8 clean

- **vuln module verified in-regime**: approve ×8-10/run, verified-safe buys 3+5, rigged avoided ×5+5, zero rug losses; vuln alpha +308/+388 (arb), +412/+463 (hedge).
- **crash: defense-on pays** — frozen +659/+1,634, hedge +491/+1,531 vs nodef −395/+1,051.
- **depeg: AtomicRedeem deploys but fires 0 times** — correct inertness (depeg event hits DAI, no eUSD discount; deploy-gas finding applies here too).
- Minor: `revert 45` (Aave HF not low enough) ×4 on lending-incident — small wasted gas, liquidation HF margin could absorb it.
- ascon-arb < frozen in 5/8 scenarios — identical code (LLM 401, zero revisions); the gap is improve-machinery overhead + jitter, not revision quality.

## 長時間 run での atomic 不発の原因確定（2026-09-22 診断再現）

**症状**: cdp-incident#1414 × 1440 ブロック run で、eUSD ディスカウントが ~973.7bps（$0.9026、quoted・live）まで深く開いた窓に atomic redemption が 0 発火。

**診断手順**: 償還モジュールの全早期 return 箇所（`!marketQuoted` / `blocksRemaining<5` / `buyEdge<=0` / 保有 eUSD exit 分岐 / `marketCap<MIN` / `flashSize<MIN` / `size<MIN` / get_dy catch + buy パス到達マーカー）に計測ログを入れ同一タイムラインを再現。

**結果**: `red skip: blocksRemaining 0 < 5` が chain 1376 以降 **連続 193+ ブロック途切れず**発火。原因は `config/local.yaml` の `run.seconds: 300`（既定値）— `obs.blocksRemaining = min(blockBudget, (runSeconds − elapsed)/blockTimeSec)` のため wall-clock 300 秒で blocksRemaining が 0 に釘付けになり、償還モジュールの「閉じきれないループを開かない」ガードが以後の全ブロックを不活性化。973bps の窓（run-round ~1050）もその中。**エージェントのバグではなく、1440 ブロック run に 300 秒の run 上限を与えた計測設定ミス** — ガードは設計どおり正しく働いていた。

**副次の含意**: wall-clock ~1s/block だと、通常の 360 ブロック run でも ~round 280 以降が同じく不活性化 → これまでのローカル計測（own2 等）は償還系 alpha を**過小評価**していた可能性が高い（真値は以上）。マルチエポック計測は `run.seconds` を blocks×blockTimeSec 以上に上げる（または 0 で wall-clock 予算を無効化）必要がある。本番競技では runSeconds がエポック実時間として設定される限り正しい挙動のはずだが、開示時に要確認。

## 意思決定層 / 執行層の分離と TCA（Implementation Shortfall）実測（2026-09-27）

出典: 「執行とはなにか」（bufujini, note）の枠組み — 意思決定層（どの edge を・どれだけ持つか）と執行層（注文→約定の変換）を分け、
「注文≠約定」の不確実性を **決定価格 vs 実現値の差（IS）** として事後計測する。本レポートの構成軸として採用する。

### アーキテクチャ対応表

| 記事の概念 | 我々の対応物 |
|---|---|
| 意思決定層（目標ポジション） | 各モジュールの発火判定（venue-arb / 償還 / 清算 / SP / defense / GMX gap / vuln）と `prompt.md` 駆動の LLM 改訂 |
| 執行層（注文→約定） | action エンコード・priority fee 入札（bid ceiling）・sdk 事前検証・マイニング・GMX keeper 約定・終端 unwind |
| 注文≠約定の不確実性 | (a) 事前検証での送信前棄却（機会コスト）、(b) mined revert、(c) decide→mine の 1 ブロック遅延中の fair 変動、(d) GMX keeper の非同期約定、(e) 同ブロック内順序 |
| 執行層の防御 | bid ceiling（期待利益比）・EV floor・end-gate・revert breaker・exit 経路の非ゲート |
| AMM 特有 | インパクトは関数で決定的（√則の推定が不要）→ 執行残差は fee と上記 (a)-(e) に集約。逆選択は informed-flow の venue 側で LP が負う（我々はテイカー） |
| TCA ループ | 下記スクリプト。決定時 fair・約定ブロック fair・fee/gas・revert・keeper 遅延・終端 unwind を tx 単位で分解 |

### 計測方法（外部スクリプト、agent コード非改変）

`report/tca/tca.py` が run 成果物 + 生存 anvil から tx 単位で算出:
- **realized** = 自己 tx ブロックのウォレット差分（balanceOf / ETH 残高、WETH wrap 含む）を **約定ブロックの on-chain oracle fair**（= agent が observation で見た fair）で評価
- **paper** = 同じ数量を **決定ラウンドの fair** で評価 → **delay** = paper − realized（決定→約定の 1 ブロックの fair 変動、数量固定）
- **gas** = gasUsed × effectiveGasPrice × fair_WETH
- **expected** = 意思決定層の見積り（signals の spreadBps/gapBps × notional。venue-arb / defense のみ存在）→ **IS = expected − net**
- GMX は Transfer の counterparty が GMX コントラクトの脚を分離し、**keeper 約定ブロックに帳簿づけ**（entry の担保送付 → keeper 約定 → exit 注文 → keeper 精算のライフサイクル）
- **整合性検査**: Σ flows を run の `alphaRefFair` で評価 − gas が `summary.json` の alpha と一致すること（下記 Δ 1 / Δ 2 USD < 0.1%、WBTC 参照近似 + 未評価トークン分 + ステーブル par 評価分。集計窓は summary の fromBlock/toBlock に一致させ、0.2% 超は WARN）

### 実測（cdp-incident#101、360 blocks、両 agent frozen、GMX 有効 — PR #30 merged tree で再計測）

⚠️ 本節の数値は **merged tree（PR #30 後、`mix32(seed^salt^configDigest)` 導出 + 範囲化 trapezoid）** で取り直したもの。
同じ `cdp-incident#101` でもスケジュールが別物: crash は block 170 @12.4%（全回復）→ **block 250 @14.6%、
ramp 4 / hold 6 / decay 6、`recoverFrac` 0.436 で約 44% しか戻らない**。さらに liquidityPull 59.1% と
eusdDepeg 80.5% が同 250 ブロックに重なる。結果、noop の P は旧 +322 → **−26,297**、
ascon-arb −23,765（T 55.2）/ ascon-hedge −23,288（T 58.8）の全員大幅マイナス run で、
alpha は「損失をどれだけ減らしたか」の差として読む必要がある（gap フェード利益も回復分に比例して半減）。

| | ascon-arb | ascon-hedge |
|---|--:|--:|
| mined tx ブロック / revert / 送信前棄却 | 29 / **1** / 0 | 24 / **2** / 4 |
| summary alpha（採点値） | +2,639 | +3,114 |
| TCA 整合（Σflows@ref − gas） | +2,640（Δ 1） | +3,116（Δ 2） |
| gas 合計 | 49.7 USD | 45.8 USD |
| delay 合計（paper − realized） | −203（有利側） | +192 |

モジュール別 net（約定 fair 評価、gas 込み）:

| module | arb n / net $ | hedge n / net $ | 執行層メモ |
|---|--:|--:|---|
| gap(GMX) ライフサイクル | 4 / **+1,465** | 4 / **+1,088** | entry 決定 r1448 → mined 1449 → keeper 約定 1450（1 ブロック）。exit 決定 r1472 → mined 1473 → keeper 精算 1474（1 ブロック）。検出 gap −14.9%（fair 2,543 vs ref 2,987）。担保 6,204 / 4,616 USDC 全額返還 + 利益は WETH 建て（0.5 / 0.4 WETH — recoverFrac 0.436 で戻りが半分なので旧 run の約半分）。実行手数料 0.03 ETH × 2 は keeper が返金（翌ブロック着金） |
| venue-arb | 11 / +606 | 15 / +924 | expected 942 / 1,991 → **IS +336 / +1,108（= 見積りの 36〜56% が fee・インパクト・遅延で消える）**。hedge は crash 窓の大 spread（381〜648bps）を拾ったため見積りが大きく、その分インパクト・revert（440bps balancer 脚が BAL#507）に食われた。arb は小窓厳選で IS 率を抑えた |
| defense-sell | 7 / +2,164 | — | expected 1,949 → IS **−215**（見積りより良い）: crash ramp 中は fair が売却後にさらに下がるので「早く売る」ほど fair 評価で得 |
| atomic-redeem | — | 1 / +2,626 | 単 tx で完結（flash 調達）→ delay 0、gas 9.3 USD。eusdDepeg 80.5% で窓が深く、旧 run（+2,349）より大きい |
| liquity-liquidation | 1 / +526 | — | 200 eUSD gas comp + 0.05 ETH 担保（+0.5%）、gas 6.4 USD |
| sp-underwrite | 3 / −5 | 3 / −13 | acquire → park → exit のライフサイクル net。SP 預託中に burn が来ず取得 fee 分のみ微損 |
| redemption / premium-sell / atomic-deploy | 5 / +12 | 3 / +3 | 小口。redemption unwind（WETH→USDC）は crash 窓の slippage で両 agent とも revert（arb r1446 / hedge r1446 — mined revert の内訳）。deploy は gas ~0.3 USD のみ |
| 送信前棄却 | 0 | 4 | sdk 事前検証で棄却 → gas 0（hedge に「TroveManager: nothing to liquidate」1 件を含む）。機会コストは件数のみ報告（反事実 fair 経路は再構成不能） |

### レポートでの位置づけ

1. **執行層の損失は意思決定層の利益に対して小さい**: gas は alpha の 1.9% / 1.5%。mined revert は 1 / 2 件（旧 run 0）— 全件が crash 窓の価格変動下での unwind / 大 spread 脚で、回復しない crash で生じた executional noise。「執行層で意思決定層の利益以上を失えば負け」の基準には依然余裕
2. **遅延コストは符号を持たない**: decide→mine 1 ブロックの fair 変動は arb −203（有利側）/ hedge +192。crash 局面の defense では系統的に有利（ramp 中の売り、IS −215）。シグナル寿命 1 ブロックのモジュールを「全量即時」で執行する設計判断の裏付けは変わらず
3. **GMX だけが「注文≠約定」構造を持つ**: entry/exit とも keeper 約定は +1 ブロック（1448→1450 / 1472→1474）で、担保返還・利益 WETH 着金・手数料返金が別ブロックに分散する。gap モジュールが「entry を翌ラウンド観測・exit を 3 ラウンド再送」で設計されている理由はこの実測で説明できる。この run でも再送は発生せず（1 回で約定）
4. **ライフサイクル会計の必要性**: per-tx の cash flow では GMX entry が −6,292、SP park が −6,250 に見える。keeper 精算・exit 脚まで結合して初めて +1,465 / −5 という正しい net になる。レポートの数値は必ずライフサイクル単位で提示する
5. **採点との接続**: TCA の Σflows@ref − gas が summary alpha と 0.1% 未満で一致（Δ 1 / Δ 2）→ 採点値 P の内訳をモジュール別・執行層別に説明できる。T（seed 相対）はこの上に μ_s/σ_s が乗るだけなので、モジュール寄与の議論はこの分解で完結する

### 限界（明示）

- expected は signals の bps × notional で、正確なクォート・サイズに基づく IS ベースラインではない（venue-arb / defense 以外は未定義）。GMX・償還・清算の「決定時期待値」は logs から直接算出不能
- 送信前棄却 / 不発機会の機会コストは反事実 fair 経路が再構成不能のため件数のみ
- hedge の block 1450 で 2 本の own tx が同時 mined（venue-arb + 別 module）→ TCA は両方を venue-arb に合同帰属（WARN 出力済み）。keeper 手数料返金が別 module tx と同ブロックに着金した場合も同様の帰属揺れがある（合計は不変）
- 1 run（cdp-incident#101）の実測。他レジームは同スクリプトで再現可能（要 `--keep-anvil`）
- WBTC の参照 fair は最終ブロックの WETH/WBTC 比で近似（この run の WBTC 取引は 5 件）
- eUSD の安定資産 par 評価誤差はこの run で最大 79.2 bps（採点は市場マーク）

---

## Round 2 再ベースライン結果（merge `242b94c`、KeyedRng + 1 ETH funding、2026-09-29）

全 91 run 全 rc=0（82 直列キュー + TCA 3 + docker 2 + stability matrix 4）。decide timeout 0・早期終了 0。own-tx revert は計 322（incident/攻撃系レジームと standings ロスターに集中、ascon 系・baseline 双方に 1-12 件程度の戦略拒否 — gas 枯渇ではない）。
`scoring_unpriced_holdings` は 8 run で 1 件ずつ発火（7/8 が cdp-incident）。正準データは `measurements/*-rng.json`、
詳細と新旧対応は `measurements/seed-rebaseline-inventory.md` §8。

**資金スケールの変化**: `funding.ethWei` = 1 ETH（旧 100 ETH）。basket ≈ 1 ETH + 8 WETH +
25,000 USDC + 0.4 WBTC ≈ 76k USDC。P の絶対値は旧計測より小さいスケールに縮小し、
noop の P は basket の β drift をそのまま載せる（calm#101 で −144、stability#2020 で
−211〜−1,973）。**α（baseline 差し引きの超過分）は依然エージェントの稼ぎを示す**。

**sweep（arb/hedge α、2 seeds 平均の印象。lending#1414/1515 で ascon revert 計 6、sweep-a/b は 0）**:

| regime | arb α（101/202） | hedge α（101/202） | noop P |
|---|---:|---:|---:|
| calm | +91 / +733 | +371 / +492 | −144 / −498 |
| cex-drift | +2,321 / +2,211 | +2,705 / +2,233 | −2,913 / −1,535 |
| informed-flow | +1,279 / +1,426 | +892 / +1,341 | −144 / −498 |
| whale | +5,994 / +6,893 | +6,446 / +7,770 | −144 / −498 |
| crash | +1,267 / +5,089 | +1,780 / +5,572 | +1,237 / −659 |
| depeg | +684 / +555 | +1,018 / +434 | −144 / −498 |
| depeg-persist#101 | +883 | +699 | −144 |
| lending-incident | +2,762 / +7,764 | +5,587 / +4,902 | −1,811 / −1,616 |
| vuln | +821 / +835 | +475 / +862 | −144 / −498 |

**非決定性（Round 2 の最重要所見）**: 同一 seed replicate で引かれた `stress_schedule`
event 列が一致するにもかかわらず結果が ±3-5k 乖離（lending#101: gap 寄与 +5,067 → −2,771 の符号反転）。
**イベント列は決定的、結果は非決定的** — 実行順（wall-clock）ジッターが venue 先着効果を
通じて結果を動かす（lending#101 は runStartBlock まで同一で乖離したため確定。cdp#101 は
event 列が一致したまま runStartBlock が 1192/1194 に揺れた）。3 体 twin の run 内 spread 観測最大 |Δα| ≈ 4,780（spike#101）。
**~4.8k の帯域内では 1 seed の ON−OFF 差・順位・モジュール帰属は判断不能**であり、
本書の単発数値差は全てこの caveat の下で読むこと。

**ablation 双子差（Round 2、Δα = OFF twin − ON、+ は OFF が良い = モジュールが P を下げた）**:

cdp#101: nored +961 / noliq +1,886 / nosp +874 / nodef +49 / noatomic −690；cdp#1414: +572 /
−1,142 / −1,711 / −1,752 / −2,275；cdp#3030: +873 / −616 / +222 / +16 / +789；
lending#101: −1,078 / +1,395 / +2,366 / +51 / +1,488；lending#1414: +295 / +2,078 / +1,155 /
+1,672 / +27；depeg-persist#101: +338 / +176 / −15 / +64 / +251。符号が regime・seed で散り、
帯域内 — **Round 1 での「cdp で redeem loop 弱い負寄与」等の読みは Round 2 では再現せず**。
モジュール効果の主張は複数 seed 平均でしか立たない。

**EV floor（`EV_MIN_USD=$50`）非対称**: floor=0 双子（arb-noev）との差 — whale −4,900/−5,960
（floor ON が大きく優位）、cex-drift +1,230/+130、calm −227/+166。6 run 計 ~+9.6k で floor ON が
有利。whale 局面での薄利追撃を捨てる保護として機能する一方、drift 局面の実 EV を棄てる。

**standings（14 体ロスター、T = 規約 §4.3 の tScore）**: noop が launch#1414（T 63.8）・
#1515（56.8）・depeg-persist-eusd#1414（69.1）・#1515（58.4）で全 agent 中 T 最大 — baseline は
T 母集団外なので公式順位ではなく参照値だが、4/14 run で全参加 agent が do-nothing を
下回った = 全員が市場に負ける regime。他 regime のトップは noliq/nodef/loose/pegdeep/frozen が分散。
ascon-arb の T は 41.8（spike#1414）〜60.6（cdp#1515）。

**stability-2020（state 持越 matrix、4 シナリオ）**: arb α calm +279 / crash +4,340 / cex-drift
+1,604 / lending +3,598；hedge +514 / +5,498 / +1,355 / +4,144。noop P −211〜−1,973。

**aging-lite（1440 blocks ×4、seed 1414）**: revert は ascon-arb@cdp#1414 の 1 件のみ（1440 ブロック run は α 未算出で
P/netPnl のみ）。

**aging-45k（45,000 blocks ×6、seed 1414、子セッション並列 — 完結）**: 全て 45,000 blocks 完走・revert 0・
decide error 0。45k run は reconstruct の ~1,000 ブロック sweep 上限を超えるため equity-curve α は未算出
（JSON の `alphaUsdc` は全ファイルで P − noop P の same-mark twin delta に統一。T は JSON 記載がある run で併記 — cdp-incident は tScore も欠測）。
- depeg-persist-eusd（`aging45k-depeg-persist-eusd-rng.json`）: noop −496 / arb +3,085（T 60.0）/ hedge +1,564（T 40.0）
- calm（`aging45k-calm-rng.json`）: noop −496 / arb +3,205（T 40.0）/ **hedge +4,218（T 60.0）**
- cdp-incident（`aging45k-cdp-incident-rng.json`）: noop −867 / arb +5,194 / **hedge +8,345**（T 未算出）
- crash（`aging45k-crash-rng.json`）: noop −4,764 / arb +361（T 40.0）/ **hedge +1,436（T 60.0）**
- lending-incident（`aging45k-lending-incident-rng.json`）: noop −939 / arb +3,687（T 40.0）/ **hedge +8,568（T 60.0）**
- informed-flow（`aging45k-informed-flow-rng.json`）: noop −324 / arb +633（T 40.0）/ **hedge +1,361（T 60.0）**

twin delta（P − noop P）: eusd +3,581/+2,060、calm +3,702/+4,715、cdp +6,060/+9,211、crash +5,126/+6,200、
lending +4,626/+9,507、informed +957/+1,685（arb/hedge）。45k では hedge が 5/6 レジームで arb を上回る
（短期 sweep の arb>hedge 傾向と逆転、eusd のみ arb 優位）。**ただし逆転差分は +728〜+4,881 で lending のみ
~4.8k twin spread 帯域を超え残り 4 件は帯域内** — 1 run/レジームでは実行順ジッターと戦略効果を分離できず
方向の一致の示唆に留まる（`ascon-new-edges.md` メモ 8）→ **追試確定**: 45k/#1515 では順位のみ
複製（calm Δ +114・lending Δ +379、共に帯域内）、10k/#3030 では cdp が arb 優位に反転 —
「hedge 優位」の戦略帰属は不可で検証クローズ。noop P は −324〜−4,764（crash が最大の basket 損失）。

45k パッケージからの洞察・改善点（詳細は `ascon-new-edges.md` 「aging-45k から得られた洞察・改善点」節）:
flow wallet の gas budget が run 長非連動で run の 87-93% GMX flow が不在になる upstream 制約、45k では
equity-curve α 再構築不可（sweep 上限 ~1,000 ブロック）、AtomicRedeem の usdcMinOut が深さを過大評価
（eusd ~13.9k fires がほぼ全て pre-send 拒否）、1 ETH 下で特殊モジュール実質凍結（EV floor が資金非連動）、
`no_arb_persistent_warning` 4 レジーム計 9,565 件（乖離幅 ~86-689bps）は未収穫 edge 帯 = 次の計測候補
（警告帯を直接取る agent 変体）。

**TCA / docker parity**: TCA は cdp/lending/crash #101 で再生成済み（`report/tca/`）。
docker parity（docker-default ロスター、本番同等の ERIS_* のみ env 転送）は calm#101 と
lending#1414 で全 4 コンテナ正常起動（venue-arb revert 9 のみ）— calm α: venue-arb +261 > hedge +56 > arb −44；
lending α: hedge +4,858 > arb +2,612 > venue +758。焼き込み既定値のみで全モジュール動作を確認。
