# ASCON devnet レポート — `at` ライブ運用トラック（2026-11-21 時点）

練習 devnet（永続チェーン・自己ホスト参加）での `at` 稼働実績と、運用から得た
マイクロ構造の知見。`ascon-report-draft.md`（バックテスト計測版）と対をなす
ライブ版。数値は `ascon-dash` の `runs/.../matrix.json` と `~/.ascon` 各 lane
ログから直接引き直した。

## 成果（採点セグメント実績）

公式採点は提出バンドルをシナリオ行列で replay する方式（ADR 0017/0020）。
練習 devnet の日次順位は連続チェーンの日次リターンで決まり、下表の
`netPnlUsdc` はその参考値（ADR 0021）:

| セグメント | `at` | 順位/参加者 | 上位競合 |
|---|---|---|---|
| 2026-11-16 | -4,805 | #53/59 | corki +282k |
| 2026-11-17 | +4,937 | #13/59 | corki +513k |
| 2026-11-18 | +7,925 | #12/59 | corki +83k |
| 2026-11-19 | **+860,179** | **#1/59** | nemophilax +373k |
| 2026-11-20 | **+1,188,686** | **#1/59** | corki +278k |

- 初期資本 ~8.9M USDC に対し s43 は **約 +13%**/日。2 日連続トップ。
- 11-16 の負けは運用基盤未整備期（env 未配信で opt-in lane が死んでいた等）。
  以降の改善サイクルで正転し、+80〜120 万規模の利益を記録。
- 一方 trend 日（11-17/18）は levered-long 等の方向性戦略が上位 — band-taker
  は薄い市場では着実に稼ぐが、方向性ドリフトでは出力が限られる構造。

## エージェント構成（`example/agents/band-taker`、frozen）

`at` は単一戦略が多 lane を束ねる構成:

| lane | 役割 | 主な機構 |
|---|---|---|
| band tier | venue 間スプレッド裁定 | profitBps > `BAND_MIN_BPS`(100) で buy→sell 往復。`ATOMIC_BAND_ENABLED=1` で ArbExecutor (`0x4F3ed…`) 経由の atomic rawTx |
| floorSell | sell venue が fair 割れでも往復可能な経路（PR #194） | `baseOut=0` の残余ゼロ round trip、atomic executor 必須 |
| micro tier | 25-100bps の薄いスプレッド | `MICRO_ARB_ENABLED`（現行 OFF — 薄い市場で損失観測） |
| yield lane | 待機資産の Aave/SP 供給 | keep-floor 超過分のみ供給、供給のみ間隔制御（PR #187/188/190/193） |
| sleeve stop | 保有在庫のドローダウン防御 | 保有中ピークからの下落（既定 200bps）でトランシェ分売却 |
| revert brake | 失敗送信の抑制 | pending 未着弾が `FAIL_TRIP=3` 連続で `FAIL_MUTE_BLOCKS=60` の pair mute |
| pending-legs | 共有 EOA の他プロセス支出を net する横断ジャーナル | `/home/ubuntu/.ascon/state/pending-legs.json`（issue #59） |

併走プロセス: `executor-runner`/`executor-wbtc`/`executor-lst`/`executor-lp`/
`sweep-runner{,-wbtc}`/`liquidation-watch`/`trove-watch`（watchdog で再起動
管理）。ウォレットは lane ごとに分かれているが、bot 本体・executor-runner・
liquidation-watch・trove-watch は同一署名鍵を共有する — 送信滞留や残高
調整の影響範囲はこの共有群で見る必要がある。

## 運用基盤（信頼性の源泉）

- `supervise-at.sh`（bot 再起動）→ `watchdog-executor.sh`（lane 再起動）→
  `meta-watch.sh`（watchdog の watchdog）の三重監視 + `stale-watch-at.sh`
  （decide/mempool イベント停滞検知）+ cron `@reboot`。
- 15 分ごとの keepalive 自動化で env 健全性（`*_OPS=1` カウント、decide 停滞
  >120s）を検査 — env 未配信のサイレント失敗（`*_OPS=0` で lane が全休止）
  を発見・恒久対策済み。
- 改善サイクル: 4h ごとの分析 → ローカル `node --import tsx --test`（140 件）
  検証 → draft PR → ユーザー承認 → merge → bot 再起動。本レポート時点で
  devnet 由来の修正 ~20 PR merge 済み（#183-#196）。

## マイクロ構造の実測知見（ライブ観測）

- **着弾遅延 ~208-228 ブロック（~7 分）**: at EOA の per-sender FIFO が
  ~200 深さで滞留。価格バンドは執行までに動くため、profit/minOut ガードで
  stale fill を落とす設計が必須（実際に機能）。
- **phantom spread**: rawTx 送信イベントの ~87% が `submit_failed`
  （11-21: submitted 183 / failed 1277、理由 `profit.` 588・
  `Too little received.` 485）。`submit_failed` は送信前シミュレーション
  revert・通信エラーを含む送信段階の失敗で、着弾後 revert 率とは異なる
  （着弾率の計測にはレシート照合が必要 — ゲートウェイは旧 receipt を
  剪定するので explorer api/v2 を使う）。
  quote 時点のスプレッドが着弾時に消える（競合先取り or 見積り楽観）—
  PR #196 で emit 時見積りを miss telemetry に載せ、revert 理由との相関を
  計測開始。
- **band 供給は薄い**: 11-21 の band peak は大部分が 100bps ゲート未満
  （中央 ~70bps）。>100bps は散発（355 ブロック/日）。mute が本物の
  スパイク 2 回（peak 154/218）を坐視させた教訓から telemetry を追加。
- **RPC 輻輳**: gateway は client あたり in-flight 上限 16。~17 プロセスが
  共有すると decide が飢餓する（11-20 incident）。自己修復したが再発時は
  運営への上限引上げ相談が次の段。
- **ログ設計の注意**: `at.jsonl` の decide 行は **declined（noop）と判断
  エラー/タイムアウトのみ**記録される（`botMain.ts` invokeDecide）。通常
  emit は mempool イベント側にしか出ない — 「全 noop」≠「無活動」。
  監視は decide 行の鮮度ではなくエラー行と mempool イベントの両方で見る
  （stale-watch 修正済み）。

## 改善履歴（抜粋、devnet 観測由来）

| PR | 内容 |
|---|---|
| #187/#190 | yield 送信用 settle 保留・in-flight dedup（churn 止め） |
| #188/#193 | Aave yield floor の dead-band + 非対称 emit throttle |
| #191 | thin レジーム中の micro 送信抑制 |
| #194 | floorSell round-trip（残余ゼロ・atomic のみ） |
| #195 | `obs.history` 欠損を normal-regime へ degrade |
| #196 | miss telemetry に emit 時見積り（estBps/estUsd）を同梱 |

## エッジ・カタログ（発見順、MECE 整理）

各エッジに「発見方法 → 検証方法 → 機構/式 → 実装 → 現状」を揃える。
検証方法の凡例: **双子** = 同一 run 内の ablation 双子差（seed 分散キャンセル、
残留ジッター観測最大 ~±4.8k — 標本最大であり誤差上限ではない）；**計測** =
メトリクスの直接観測；**probe** = チェーン不要の decide() プローブテスト；
**ライブ** = devnet 実稼働ログ。旧計測（Round-1、KeyedRng 導入前）の数値は
断り書きを付け、再計測（Round-2）値と区別する。

### 1. 価格参照の非対称性（仲裁の本命）

- **発見**: バックテストのモジュール寄与分析 — par 参照を持つ取引が市場同士の
  裁定を上回った（+466 α 寄与）。設計上「プロトコル規定の固定参照 vs
  リアルタイム市場」の乖離が最も安全なエッジ。
- **式**: 発火判定 `buyEdge = discountBps − redemptionRateBps −
  RED_EXIT_COST_BPS − RED_SAFETY_BPS`（手数料・出口コスト・安全幅を差し引く）。
  サイズ: 通常経路 `min(wallet × RED_BUY_FRACTION_BPS/10⁴, marketCap)`、
  atomic フラッシュ経路 `min(marketCap, ATOMIC_MAX_USDC_UNITS)` —
  フラッシュ借入のためウォレット残高に依存しない。
- **検証**: nored 双子で +1,095〜+1,603 α（cdp-incident、Round-1 計測）。
  depeg では redDiscount=0 で不発 = 担当境界が設計どおり。
- **実装**: `ascon-arb` 償還モジュール + `AtomicRedeem` フラッシュ契約
  （atomic path ゼロ revert 実測）。

### 2. 清算エッジ（Aave + Liquity Trove + SP）

- **発見**: lending-incident で HF<1 の victim が放置されていることを観測 →
  清算モジュール実装。Trove 版は外部記事（JPYC プレミアム分析）との照合から
  「借りて売る」側を補完。
- **式**: 清算収益 = `min(debt × closeFactor, 担保端数) × bonus − gas`。
  close factor: hf<0.95 → 100%、以上 → 50%。SP underwrite: 預託 eUSD が
  breach icr burn を捕捉 → 担保配分を fair で mark。
- **検証**: noliq 双子で cdp#1414 −2,179 α（Round-1 計測）。
  SP off 双子（nosp）比は Round-1 で +1,328 α だが、Round-2 再計測では
  OFF 側が +4,183 α 上回る単発観測 — ~4.8k 帯域内のため帰属不能と記録。
- **実装**: `liquidation-watch` / `trove-watch` lane + SP 燃料転用
  （rescue gate: icr<1.45 で償還抑制し自己共食いを遮断）。

### 3. band 裁定（ライブ主戦場）

- **発見**: ライブ転換時の戦略選定 — venue 間スプレッドが最も持続的に
  供給されるエッジ。
- **式**: `profitBps = (sellPx/buyPx − 1) × 10^4`（fee 込み推定）。
  emit 条件 `profitBps > minBpsEff`（= 基準値 `BAND_MIN_BPS(100)` ×
  `minBpsMul` — epoch 補正で変動）。サイズ `min(見積もり取引量
  probeUnits, 予約控除後残高 × BALANCE_BPS/10⁴, BAND_MAX_USDC × sizeMul)`。
  atomic 変形では executor が `received ≥ pull + floorUnits` を on-chain assert。
- **検証**: probe 140+ テストで emit/不発の境界を網羅 + ライブで
  submitted/failed 計測。
- **実装**: band tier + `ATOMIC_BAND_ENABLED` rawTx 経路。

### 4. floorSell round-trip（残余ゼロ裁定、#194）

- **発見**: ライブ観測 — sell venue が fair 割れでも往復で利益が出る pair が
  mute 時に全 veto されていた。通常経路は残余在庫を持つため veto 対象に
  なっていたが、atomic なら残余ゼロで通せる。
- **式**: `floorPick`: mute 中ペアを先に除外した上で、sell 場が
  `fair × (1 + SELL_MIN_FAIR_BPS/10^4)` 未満でも `profitBps > minBpsEff`
  （通常の実効 band 閾値）なら候補 — 例外にするのは売値の下限だけ。
  `baseOut = 0`（residual-free）。
- **検証**: probe で「atomic なし→noop」「atomic あり→emit」を対比確認。
  ライブの telemetry 注視中。
- **実装**: `pick.floorSell` フラグ、atomic 必須ガード。

### 5. revert ブレーキ（失敗フィードバック）

- **発見**: devnet で phantom spread への連続送信がガスを焼く（競合先取りで
  quote が着弾時に消える）→ 未着弾判定と mute が必要。
- **式**: miss = 送信後 settle 窓内に spend 側残高が不動
  （`movedUsdc/movedBase` 判定）。`streak ≥ FAIL_TRIP(3)` →
  `muteUntil[key] = now + 60`。
- **検証**: probe で miss 累積→mute→復帰の遷移全経路 + ライブの
  mute 理由行。landing サンプルで着弾遅延 ~208-228 ブロックを実測。
- **実装**: `pendingSends`/`missStreak`/`muteUntil` + landSamples
  telemetry（#183）+ miss 時見積り同梱（#196）。

### 6. マイクロ構造防御（薄い市場対応）

- **発見**: devnet 観測 — band 供給が ~70bps 中央で 100bps ゲートを滅多に
  越えない日が続き、micro tier（30-100bps）の送信が損失へ。
- **式**: thin 判定: 窓内サンプルが THIN_MIN_SAMPLES 以上で
  `max(窓内peak) < BAND_THIN_BPS(120)` → micro 送信抑制
  （`MICRO_ARB_THIN_SUPPRESS`、PR #191）。発注閾値 100bps とは別の専用閾値。
  adaptive cap も用意（OFF 既定）。
- **検証**: probe + ライブでの送信/損失計測 → 現行 MICRO 全面 OFF。
- **実装**: micro tier 機構一式（保持、env で再有効化可能）。

### 7. 待機資産 yield（Aave/SP）

- **発見**: ライブ観測 — 裁定に回らない USDC/WETH が無収益で滞留。
- **式**: 供給 = `avail − keepFloor`（floor 未到達時は withdraw）。
  dead-band（`YIELD_AAVE_STEP_*`）+ 供給のみ間隔制御
  （`YIELD_SUPPLY_MIN_INTERVAL_BLOCKS`）で ping-pong 抑制。
- **検証**: churn 実測（~160 → ~17 送信/h）+ probe で dedup/境界網羅。
- **実装**: yield lane + 保留メカニズム（#187/188/190/193）。

### 8. 運用基盤系エッジ（稼働率 = 利益）

- **発見**: 運用中の障害列挙 — env 未配信のサイレント休止、watchdog 未環境、
  bot スタール、stale-watch 誤発火、decide 行=declined のみ仕様。
- **検証**: 全て再現観測 + 恒久監視化（keepalive 15 分の自動検査）。
- **実装**: 三重 watchdog + stale-watch 改訂 + keepalive 自動化。

### 未採用エッジ（検証で却下）

| 候補 | 検証結果 | 結論 |
|---|---|---|
| EV floor 撤廃 | 双子で符号が seed 依存 | ジッター内、不採用 |
| crash 防御 −150bps 浅型 | 全 6 シナリオ劣化 | 深型 −400bps が正解 |
| vuln regime exploit | rug 狩り agent 不在を確認 | Hacker 判断待ち、保留 |
| informed-flow join | net 期待値 −$150〜+$750/run | 「座る」が正解 |
| launch lane | 機構実装済み | 観測価値不足で OFF（#189） |

## 環境要因（運営側の変更が結果に効いたイベント）

戦略の手付けと切り分けるため、運営側・インフラ側の変更で結果が動いた
イベントを記録する。セグメント評価はこの列とセットで読む。

### 公式更新履歴（https://ascon-dash.nyx.foundation/updates）

| 日付 | イベント | `at` への影響 |
|---|---|---|
| 10-05 | 練習環境リビルド: 全 venue アドレス変更・残高/建玉クリア・順位リセット | manifest 再取得必須。本運用開始前の出来事だが、reset 型イベントの定型として記録 |
| 10-08 | priority fee 上限（5 gwei）撤廃。参照価格を環境がブロック生成直前にコントラクトへ直書き（入札で価格更新を先回り不可）。環境イベント取引は通常 fee 化。最低受取額が設定されるのは launch 波の買い/売り戻し・depeg の売り/買い戻し・whale で、流動性引抜は minReceived=0（slippage で取り消されない） | オークションの入札設計が変わる。最低受取額付きの売買が slippage で取り消される可能性 — 印字付きフローが減る方向（価格スパイク自体は参照価格への倍率処理で別機構のため影響なし） |
| 10-29（練習: 10/28〜段階切替・11/2 頃〜ギャップ非回帰） | 規約 §3.2 改定: 参照価格が開始水準へ戻らない。ギャップは戻らずエポック終了まで残存（貸借/CDP インシデント=下、スパイク=上 1 回、クラッシュ=上下半々）。CEX ドリフトは一方向でなく無方向のボラ拡大。victim 借り手を全レジームに事前配置 | **最大の環境要因**。均值回帰を仮定した取引（ギャップ後の reversion 待ち）は成立しなくなった。sleeve stop は回帰を期待せず発動、re-entry は bounce またはタイムアウトで再開する設計が必須に。実環境はブロック番号キーで段階切替のため、切替前後の混在期間あり |
| 10-29 | 参照ランタイム修正: `obs.competition.maxCompetitorPriorityFeeWei` から環境 keeper 呼び出しを除外（参照 agent は必要額の ~2 倍を払っていた）| `at` の bidding がこの値を使う区間では、修正前の観測値は競合入札を過大評価していた可能性 |
| 10-28 | 日程変更: 練習環境は 11/30 まで延長（リセットせず継続）、ライブ競技 12/1〜12/7、レポートトラック締切 12/14 | 練習チェーンの寿命が確定 — 本レポートの提出期限は 12/14 |

### 観測した環境イベント（公式告知外・自記録）

| 時期 | イベント | `at` への影響 |
|---|---|---|
| ~11-16 | opt-in lane の `*_OPS=0` 死亡期間 | 初期の負け（#53）の要因。戦略ではなく運用基盤 |
| 11-19〜11-20 | upstream sync（#192: keyless 生成コード process、flow 予算修正、transport 抽象化）| 直後に 2 日連続 #1 — upstream 修正と改善履歴の寄与は時系列上分離不能なので併記 |
| 11-20 | RPC gateway 輻輳インシデント | in-flight 上限 16 の共有枯渇で decide 飢餓 ~7 分。観測欠損の可能性 |
| 11-21 15:26〜15:55Z | RPC gateway 504 障害（約 29 分）| eth_chainId/blockNumber が Gateway Timeout。全 lane の観測・送信が停止 — supervisor/stale-watch の再起動ループで自動復帰。この区間の成績は環境要因として扱う |
| 11-21 | `obs.history` 欠損 | PR #195 で degrade 対応 — 環境側の仕様揺れを戦略側で吸収 |
| 継続 | manifest/venue 再配置・chain reset | reset 時は manifest 再取得 + 運営公開の deployments.json から `constants.local.ts` を再生成 — 未更新だと旧アドレスへの送信失敗が自己起因に見える |

- **評価方法**: セグメント成績が急変した時点で manifest diff・upstream
  merge・運営の updates ページを先に確認し、環境要因を除いてから戦略側の
  収支を読む。特に §3.2 改定（10/28〜切替）は「ギャップ後の挙動」の正誤を
  変えるので、切替前後の取引は別枠で評価する。
- **運用ルール**: 本節は改善パスで随時追記 — updates ページの新規エントリや
  観測した環境イベントを「環境要因」として数値解釈と切り分けて記す。

## 残存ギャップと今後

- miss telemetry ↔ revert 理由の相関分析（floor 楽観 vs 競合先取り）を
  次パスで実施 — 寄与が見え次第 floor 計算または emit 条件の調整。
- directional regime 対応: trend 日は levered 系に負ける。band 層とは別に
  方向性の薄い暴露を持つかは要検討（LP lane の価格感応を拡張する案あり）。
- 本番移行時: env は配布不可なので運用差分は全てコード既定値へ焼き込み
  （既存方針通り）。devnet 専用挿し値（pending-legs path 等）の整理を
  提出時点で実施。
