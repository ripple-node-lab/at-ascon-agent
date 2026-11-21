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

## 残存ギャップと今後

- miss telemetry ↔ revert 理由の相関分析（floor 楽観 vs 競合先取り）を
  次パスで実施 — 寄与が見え次第 floor 計算または emit 条件の調整。
- directional regime 対応: trend 日は levered 系に負ける。band 層とは別に
  方向性の薄い暴露を持つかは要検討（LP lane の価格感応を拡張する案あり）。
- 本番移行時: env は配布不可なので運用差分は全てコード既定値へ焼き込み
  （既存方針通り）。devnet 専用挿し値（pending-legs path 等）の整理を
  提出時点で実施。
