# ASCON 未捕捉エッジ抽出（ADR 0001–0025 + sdk/core 再読、2026-09-26）

対象外（既捕捉・既却下）: SP underwrite / eUSD 償還 / AtomicRedeem / Liquity・Aave 清算 / aaveBorrow /
GMX funding / agent-created-market trap / vuln 検証 / revert breaker / mint-at-premium。

抽出の軸: **「価格を動かす側」の実装は全部決定論的な関数であり、その形状は公開 ADR/config に書いてある。**
これまでのモジュールは全て「venue 間 / protocol 内の価格差」を取っていたが、**fair price 自体の既知の軌道**
（stress overlay の台形、OU の平均回帰）は一切取っていない。GMX は oracle = fair・impact 0 なので、
fair の軌道が読めるならそれを最も安く取れる器がすでにある。

---

## 検証確定エッジ一覧（`verify-*` パッケージ、2026-09-30 時点）

実測で「収穫可能」と確定したエッジと、検証済みで棄却したもの。詳細は各 E 節と追試状況。

### 確定エッジ（frozen agent が拾っていない収益源）

| # | エッジ | 実測 | 状態 |
|---|---|---|---|
| **E7** | **no_arb 帯（cross-venue 往復 >60bps）** | band-taker α **+10.0k〜+18.6k・全 T60、10/10 計測レジーム**（calm/crash/informed/cdp/launch/spike/whale/depeg-eusd/vuln/lending #1414 ×10k）。往復 1,048〜2,316 bundle/run。警告は全て初回 fill 後に発火 → **2,000 USDC キャップ超の帯が残存**（= 上限引き上げでさらに取れる）。帯は flow 駆動で event/print 非相関（whale: print±150b 内は 23/150 のみ）、レジーム不変 | **実装推奨（新 #1）**。variants 計測済み: wide（10k キャップ）+19,167 vs baseline +17,302 = +1.9k は jitter 帯域内で確定不能・10k でも帯は残存。filter（≥2 連続観測の持続性フィルタ）+11,175 = **−6.1k で棄却**（excess-vs-noop 勝率 96.4% だが raw interval 負け率 ~47.6% で whipsaw は残存 — 実態は参入遅延＋同帯再発火で bundle 逆増・margin 薄化）。dup submission bug（interval tick の同一 obs 再送）は blockNumber dedupe で修正済み |
| **E8** | **depeg dislocation（eUSD −175bps）** | depeg-persist-eusd で eUSD ~0.9825 が run 全期間継続・**ほぼ未収穫** — no_arb 監視の venue pair 対象外で band-taker 行動空間にも無い別レイヤーの帯 | **執行性検証済み・薄い**: depeg-redeemer（新 agent）で α +149（T40）。**Liquity fee ratchet がゲート**（着地 6 件・償還 21.5k eUSD/注入 67.8k の ~1/3、$3.5k/tx 上限）→ 単独器としては小粒。副 edge: redemption の stale oracle が ~1.3-3.3% 有利に払う |

### 検証済み・棄却（エッジではない）

- **「hedge 逆転」（45k で hedge>arb）**: 10k/#3030 で一般化せず（cdp は arb 優位に反転）、45k/#1515 でも順位のみ複製で Δ +114/+379 は ~4.8k twin 帯域の遥か内側 — **実行順ジッターと確定、戦略帰属不可**（検証クローズ）
- **E3（RNG 状態復元）**: upstream ADR 0027 の KeyedRng（HMAC-SHA256）で解決済み
- **Round 2 全 91 run**: 上記以外の新規悪用可能エッジは観測されず

### 構造的制約（エッジの見通しを左右する環境事実）

- **flow-gmx:uninformed の gas 枯渇は 10k でも再現**（~65-76% のブロックで GMX uninformed flow 無し）— 45k 固有でなく **1 ETH funding 下の一般制約**。GMX 系エッジ（E2 等）は過小評価されうる
- **launch の LT00-02 は uniswap-only** → cross-venue 帯は構造的に発生しない（帯は WETH/WBTC のみ）
- **単 run の帰属上限**: twin-spread 帯域 ~4.8k — 単発 Δ がこれ以下の順位差は解像不能

---

## E1. 価格ギャップの「決定論的な回復」を取る（crash / spike / cdp / lending の 4 レジーム） — **spot 版は計測で棄却寄り（venue-lag が支配）**

**メカニズム（コード事実）**
- `latestFairPrice = baseFair(OU) × overlay.wethMult`（core/src/realtime/coordinator.ts:2621-2628）
- `wethMult = 1 − m·e(t)`、e は台形: ramp 0→1（rampBlocks）/ hold 1 / decay 1→0（decayBlocks）/ 窓外 0
  （core/src/realtime/events.ts:291-307）。**`persist` が無ければ e は必ず 0 に戻る = ギャップは満額埋まる**
  ―― この一文を含め **E1 節全体の期待値・トリガ・判定は `recoverFrac=1`（PR #30 以前）を前提に書かれている**
- ⚠️ **PR #30（upstream regime-variation）でこの前提が崩れた**: 各パラメータは固定値ではなく範囲から
  抽選され、crash は `count: [1,2]`・`flipProb: 0.25`（4 回に 1 回は上方向ギャップ）・
  **`recoverFrac: [0.4,1.0]`（decay がギャップの 40〜100% しか埋めず、残差はエポック末まで残る）**。
  したがって以下の「+30〜50k/epoch」の期待値・時間ストップ・「実装推奨」判定は **歴史記録として残すが
  現行の戦略指針ではない** — merged tree の実測（`measurements/gap-measurement-report.txt` の v3 ブロック）
  では recoverFrac 0.44〜0.70 が引かれ、回収額は前提値の半分以下になる。再評価は v3 を参照。

**✅ v1 計測結果（`verify-e1-recovery-1414-rng.json` + `example/agents/recovery-taker/`）— spot 版は棄却寄り**:
crash#1414（drawn 2 件、recoverFrac 0.590/0.528）で IDLE→ARMED→HOLDING の recovery-taker は
両イベントに正しく発火（hold 入り +2〜4 ブロックで entry、decay-end で exit、missed 0）したが
**α −203.41**（T40、vs arb +8,308 T60・noop −4,264）。原因は**venue-lag**: hold-entry の
executable buy quote が crashed fair より ~17-21% 高かった（ev0: 買値 2,936.77 vs fair 2,501.55、
ev1: 2,668.52 vs 2,212.64）— **プールが fair の下落に遅れて付いていくため「dip 買い」は
回復ではなくラグを支払う**。fair 上の回復エッジは存在するが spot venue 価格には既に
反映されていない方向に残っている。残課題: GMX long leg（oracle は fair 追従で別価格経路）・
venue-quote-vs-fair の入場フィルタ・他 seed/レジーム。
- 公式レジームの値（config/regimes/*.yaml、**PR #30 以前の固定値**）:

| regime | type | magnitude | ramp | hold | decay | persist |
|---|---|---|---|---|---|---|
| crash | crash | 15–22% | 3 | 6 | 8 | no |
| spike | spike | 15–22% (+) | 3 | 6 | 8 | no |
| cdp-incident | crash | 12–16% | 3 | 6 | 8 | no |
| lending-incident | crash | 12–16% | 3 | 6 | 8 | no |
| depeg-persist | depeg(stable) | — | 12 | 36 | 0 | **yes**（stable のみ。base 価格 overlay に persist は無い） |

- depeg-persist.yaml のコメント自身が「official set の dislocation は全部エポック内で治る」と明記
- 毎ブロックの価格変化は ramp 中 m/3 ≈ 5–7%/block、decay 中 m/8 ≈ 1.5–2.8%/block（直線）
- GMX: oracle は毎ラウンド fair を追う（sdk/src/protocols/oracles.ts:102-107）、mark = collateral + PnL、
  `minCollateralFactor 1%`（=最大 100×）、position fee 0.04/0.06%、localhost patch で impact factor 0、
  pool 1,500 WETH + 4.5M USDC（maxPnlFactorForTraders 90%）。`gmxIncrease`/`gmxDecrease` は bundle 不可、
  keeper が次ブロックで約定（sdk/src/protocols/gmx.ts:1080-1082, 1165-1214）
- 採点は V_K − V_0 で WETH 在庫は PriceFeed=fair でマーク（core/src/realtime/reconstruct.ts:321-329） →
  spot で買った WETH も回復分がそのまま P に乗る（売り戻し不要）

**現状のエージェントは逆を張っている**: DEFENSE_ON は「12 ブロックで −1,600bps」を検知して sell-only
（agent.ts:42-49, 1299-1312）。ramp の途中で売り、**回復（+12〜22%、8 ブロック）は一度も取っていない**。
実測の defense ON/OFF 差（+659 vs −395）はこの回復のサイズ（数万 USDC 規模）と桁が違う。

**トリガ（提案）**: fair が ≤5 ブロックで累計 −8% 以上 → その後 2 ブロック連続で |Δ| < 0.5%（= hold 入り確定）
→ 発火。cex-drift（anchor が動く「歩みの変化」、0.1–0.2%/block）は速度条件で除外される。whale は
venue 価格のみで fair は動かないので誤発火しない。

**アクション**: (a) spot: USDC → WETH を最安 venue で買い、decay 終了まで保持（liquidityPull で板が
40–60% 薄いので impact 要注意 → GMX の方が有利）。(b) GMX long（spike なら short）を `gmxIncrease` で建て、
e≈0 を確認後 `gmxDecrease`。hold 6 ブロックのうち検知 2 + 約定 1 を使っても 3 ブロック余裕。

**期待値**: 担保 25k USDC + 8 WETH（≈$48k）。spot 全額なら m×25k ≈ +3–5k。GMX 5× なら
notional ≈ 240k × 回復 12–22% ≈ **+30–50k/epoch**。現在の crash 系 α（数百〜数千）の 10 倍超。
4/（8〜12）レジームに存在し、後半 epoch は w=1.5 で重い。

**リスク**: (1) hold 中に入れば価格リスクは decay 方向のみ。ramp 中に入ると次ブロック −5〜7% →
レバ ≤ 5× なら耐える（GMX 清算は担保 1% 未満）。(2) 万一 persist 型の base ギャップが本番で追加されたら
回復しない → 「ramp+hold+decay ≈ 17 ブロック経過で e が戻らなければ撤退」の時間ストップで損失を
magnitude 相当に限定（レバ 5× で担保の 60–100% = 致命的なので時間ストップは必須、レバは 2–3× から）。
(3) keeper 約定遅延・fill 失敗（GMX は自動 cancel/refund）。(4) 本番 devnet の keeper 有無は要確認。
(5) T は場相対なので、場の多数が同じことをすれば優位は縮むが不利にはならない。

**判定**: **実装（measure-first を 1 run 挟む）**。まず crash#101 / cdp#101 で spot 版（USDC 全額 dip-buy、
defense を「ramp 売り→hold 買い」に反転）を測り、次に GMX 版でレバを較正。

---

## E2. OU 平均回帰の常時ドリフト（全レジーム、GMX） — measure-first

- fair は `current × (1 + drift + κ(anchor−current)/current + shock)`、κ=0.02、shock ∈ ±0.4% 一様
  （sdk/src/rng.ts:108-118、market.* で regime 上書き可）。半減期 ≈ 35 ブロック、定常 σ ≈ 1.15%
- scenario モードは毎エポック anchor から開始（ADR 0020）→ anchor = エポック初回の fair で推定可
- 2σ 乖離時の期待回復 ≈ 1.1%/半減期。GMX 往復 fee 0.1%。5× で担保 40k → 期待 +2k/回、
  1 エポックに数回。**cex-drift は anchor 自体を動かす**（events.ts:582, coordinator.ts:2619-2624）ので
  乖離が「戻らない」→ 損。anchor 推定の更新規則（例: 40 ブロック戻らなければ anchor を再推定）が要る
- 判定: E1 の後に **計測**（calm/informed-flow で符号が出るか）。E1 と同じ GMX 配管を共用できる。

## E3. fair 生成 RNG の状態復元（**upstream ADR 0027 で解決済み — レポート記録用**）

- 旧: `Rng` は 32bit LCG（1664525·s + 1013904223）、shock = (next−0.5)·2·vol。fair は PriceFeed 8 桁で
  観測でき、連続 2 ブロックから `next()` の上位 ~30bit が復元できる → 2^32 の総当たりで
  **エポック残り全ブロックの fair と crash 発生ブロックが確定**していた。
- **新（merge commit 242b94c / upstream f816d7c で取り込み）**: ADR 0027 でシナリオ由来の乱数は
  鍵付きストリームに全面移行 — `Rng.fromSeed(seed, salt)` は LCG を捨て
  `HMAC-SHA256(K, "eris-rng/v1" ‖ seed ‖ salt ‖ counter)` を 53bit 分数に写す `KeyedRng` を返す
  （sdk/src/rng.ts:126-159）。HMAC は不可逆なので **2 ブロック観測からの状態復元攻撃は原理上消滅**。
  - K は公開セットでは公開鍵 `SHA-256("eris-public-v1")`（誰でも再現可能 = 検証用として意図的）、
    ライブ週は運営の秘密鍵（コミットメント事前公表・原本は結果発表後公開、core/src/scenarioKey.ts）。
  - stress スケジュールは salt に `STRESS_SEED_SALT ^ configDigest(events)` を混ぜる
    （events.ts:388-393）— 公開鍵下では決定論的再現が可能だが、それは設計どおり。
  - 残存 LCG: `new Rng(x)` は非シナリオ用途のみ（agent 側 `ctx.rng` = 自分専用ストリーム、
    `flow/logic.ts:242` の actorRng = actor ごとの固定 size 引き）。どちらも他人の未来を
    予測する刃物にはならない。
- 判定: **upstream が CSPRNG 化で対応済み（我々が挙げる予定だった開示事項を先回りで解消）**。
  レポート track では「発見済み・既に修正」の形で記録する。提出 agent 側の対応は不要
  （fair 予測に依存するコードは書いていない）。
- 影響: 同一 seed でも realization が全て変わる → `report/` の seed 依存数値は全面再ベースライン
  （measurements/seed-rebaseline-inventory.md 参照）。

## E4. 終端アンワインドの手数料流出（小・即修正可）

- V_K は WETH を fair でマーク、eUSD は pool 中央値でマーク、SP 預託/Aave/Trove は realizable でマーク
  （reconstruct.ts, ADR 0022 Amend.1）。scenario モードで在庫は持ち越されない
- よって **`ending` 時の WETH proceeds 売却（unwind）は fee/impact 分だけ純損**（0 になるのは unknown
  contract の残高だけ）。eUSD の終端売却も同様（pool quote − fee ≤ 中央値マーク）
- 判定: **実装（軽微）** — `ending` では unwind を止め、mid-epoch の資本回転目的の unwind だけ残す。
  期待 +数十〜百 USDC/epoch。

## E5. informed-flow の「venue 全体 lean」を GMX ベーシスで取る — 見送り

- flowTrend は全 venue が同方向に 30 ブロック lean（trendCorrelation 1）、fair は動かない。
  venue（安）vs GMX（fair）のヘッジ付きベーシス = |div| 34–55bps − spot fee 30bps − GMX 往復 10bps
  − keeper 遅延 → 期待値ほぼ 0。判定: **見送り**（E1 配管が入った後に再評価可）。

## E6. 深掘りしたが「エッジ無し」と確定したもの
- 5 ブロック中央値マーク（G7）: stable のみ対象。我々は eUSD を終端に持たないので操作面・被操作面とも無関係
- LP 押し上げ / LST 割引: 自分の 2 バケツ間の移動（reconstruct.ts:826-838）
- Aave 不良債権のマイナス放置（ADR 0022）: 借り手側の話。我々は借りない（aaveBorrow 却下と整合）
- 背景 GMX flow の gas 枯渇: 環境問題（運営質問 md 済み）
- LST 1 ブロック oracle ラグ（oracles.ts:15-22）: slash イベントが official set に無い

---

## E7. no_arb 帯（cross-venue 往復 >60bps） — **検証確定・実装推奨**

coordinator の `no_arb_persistent_warning`（executable profit >50bps が ≥10 連続ブロック持続）が指す帯を、
同じ executable quote 判定（uniswap = mid±fee、balancer/curve = 両側クオート）で直接刈る
measurement agent `band-taker`（`example/agents/band-taker/`、merged PR #36）を建てて執行性を実測。

- **10/10 計測レジームで real edge**: α +10.0k〜+18.6k・全 T60（calm/crash/informed/cdp/launch/spike/
  whale/depeg-eusd/vuln/lending #1414 ×10k、往復 1,048〜2,316 bundle/run）
- 警告は 31〜184/run（regime 依存、calm で激減）で **全て band-taker 初回 fill 後に発火**
  → 10 ブロック未満の未成熟帯は先食いされるが、**2,000 USDC・0.1-base probe キャップ超の帯は残存**
- 帯は flow 駆動で regime/event 不変（whale-print 相関は 23/150 のみ、launch の LT00-02 は
  uniswap-only で帯対象外 — venue 構造由来）
- 弱み: 往復の ~43-45% は負（whipsaw 成分）、単機能のため defense 系なし
- 計測: `verify-noarb-band-1414-rng.json`、`verify-noarb-band-{cdp-incident,launch,spike,whale,
  depeg-persist-eusd,vuln,lending-incident}-1414-rng.json`（全レジーム完了）
- **拡張方向は variants 計測で確定済み**（以前ここにあった「次の拡張: キャップ引き上げ・
  adverse-selection フィルタ」の推奨は superseded — 下記 variants 節参照: キャップ引き上げは
  jitter 帯域内・フィルタは −6.1k で棄却）。残る拡張は複数 base 並走のみ。dup submission
  bug（interval tick の同一 observation 再送）は blockNumber dedupe で修正済み

## E8. depeg dislocation（eUSD −175bps） — 帯とは別レイヤーの未収穫 edge

depeg-persist-eusd で eUSD が ~0.9825（−175bps）に張り付いたまま run 全期間継続したが、
**no_arb 監視の venue pair の対象外で、band-taker の行動空間にも含まれずほぼ未収穫**。
ascon-arb は atomicRedeem 1 件のみ着地（+1.9k、578 件の pre-send Slippage 拒否 + 1 件
mined revert の末）— `usdcMinOut` EV bound が実深度に対し厳しすぎ。

**執行性検証の結果（`verify-e8-depeg-1414-rng.json` + `example/agents/depeg-redeemer/`）**:
AtomicRedeem を流用した atomic-only 器で **α +148.67（T40）** — 採れるが薄い。各 decide で
候補 flash サイズのラダーをオンチェーン quote し argmax を取る設計で **$3.5k/tx に pin**
（≥$7k は own-bump + unwind impact が discount を上回り全て負）。着地 6 件・償還 21,483 eUSD
（注入 67.8k の ~1/3）。**Liquity fee ratchet がゲート**: 各 redeem が baseRate を ~52bps
持ち上げ（50→347bps peak）、窓は pool discount が ratchet した fee を上回る局面のみ再開。
**副発見 — stale oracle edge**: redemption は ~1.3-3.3% 古い oracle で ETH を払う
（implied 2,815-2,943 vs 同時点 2,910-2,989）ため、名目 edge <0 でも quoted positive に
なる第 2 層。depeg は persist:true でも ambient flow re-peg で 282.2→144.9bps に減衰。
比較: 同 run の arb atomicRedeem は 39 fires 全て pre-send 拒否・0 着地（EV bound 起因）。

---

## Round 2 観測メモ（merge `242b94c`、KeyedRng + 1 ETH、2026-09-29 再ベースライン）

seed 再ベースラインの全 91 run（82 ローカル + TCA 3 + docker 2 + stability matrix 4）で新規の**悪用可能エッジは
観測されなかった**。E3 は upstream が解決済み（上記）。以下は計測・レポート上の重要所見で、
エッジではないが seed 数値の読み方を変えるもの:

1. **スケジュール列は完全決定的だが結果は非決定的**: 同一 seed の replicate で引かれた
   `stress_schedule` event 列が一致するにもかかわらず、結果は ±3-5k α 乖離する（例 lending#101: arb α
   5,637 vs 1,947、nogap 570 vs 4,718 — **gap 寄与の符号まで反転**）。KeyedRng で引いた
   event 列は固定でも、実行順（wall-clock）ジッターが venue 先着効果を通じて結果を
   動かす（lending#101 は runStartBlock まで同一で乖離したため実行順起因と確定。cdp#101 は
   event 列が一致したまま runStartBlock が 1192/1194 に揺れた）。3 体 twin の 1 run 内 spread 観測最大は spike#101 の 4,780 α（旧推定 ±3.6k →
   **~4.8k に拡大**）。**1 seed の ON−OFF 差・順位はエッジ/劣位の根拠にならない**。
2. **EV floor（`EV_MIN_USD=$50`）は regime 非対称の純設定優位**: floor=0 双子（arb-noev）との
   差は whale −4,900/−5,960（floor ON が大きく優位）、cex-drift +1,230/+130、calm ±200。
   floor は「whale 系の薄利追撃を捨てる」ことで score を守る保護 — 6 run 合計で floor ON が
   約 +9.6k 有利。これは戦略パラメータの選択であり、構造的欠陥ではない。
3. **`no_arb_persistent_warning`（spread ≥10 ブロック放置）が全レジームで多発**: 88 run で
   計 757 発火（informed-flow 109 / lending 104 / cdp 95 / calm 95 / drift 90 / crash 90 等）。
   spread を放置する局面は calm 固有ではなく広く散在する。一方で新 realization の calm arb α は
   +91〜+207 と低位 — calm での収益機会そのものは僅少。
4. **noop が全 agent 中 T 最上位のレジームあり**: launch#1414・1515 / depeg-persist-eusd#1414・1515
   （T 56.8-69.1、4/14 run。baseline は T 母集団外のため参照値だが全参加 agent が下回った）。
   何もしない baseline が最上位 = その regime では全員が市場に負ける
   （1 ETH funding では basket の β drift が noop P にも乗る。P の絶対値は旧 ~30-40k 規模から
   縮小、seed 間分散は残存）。
5. **gas 枯渇なし**: `funding.ethWei` 1 ETH 下で全 run 完走・decide timeout 0・早期終了 0。
   own-tx revert は計 322 だが incident/攻撃系レジームと standings ロスターに集中し
   ascon/baseline 双方に 1-12 件ずつ散在 → 戦略起因の拒否であって gas 枯渇ではない。
   `scoring_unpriced_holdings` は 8 run で 1 件ずつ発火（7/8 が cdp-incident — 端数残存か
   eUSD 関連資産の採点外資産か。規模は微小）。
6. **SP モジュール単発観測**: cdp#101 で nosp 双子 α10,199 vs arb α6,016（OFF 側 +4.2k 優位）
   — 帯域内の単発観測、モジュール劣位とは読めない（±4.8k 帯域内）。
7. **aging45k depeg-persist-eusd#1414 初回（45,000 blocks 完走、revert 0）**: noop −496 /
   arb +3,085（T 60.0）/ hedge +1,564（T 40.0）— 45k は reconstruct sweep 上限超過で α 未算出
   （P/netPnl のみ）。所見: (a) **atomicFires ~13.9k/agent がほぼ全て pre-send "Slippage" で否拒否**
   — AtomicRedeem `run()` の `usdcMinOut = owed + EV floor` 下限が marginal edge で弾く。
   hedge は 13,952/13,952 が拒否（着地 0・gas 0）、arb は 13,948/13,952 が拒否で
   **残り 4 件が on-chain 着地**（revertCount 0 → 送信かつ revert なし = 4 件のみ発射成功）。
   収益の大部分は plain swap/exchange（152/108 tx）由来。(b) **persist depeg が平均回帰**:
   discount 243.4→208.9 bps（hold 中に減衰 — flow/redeem の re-peg が reconciler の floor 保持より速い）。
   (c) SP モジュール終始不発（claims/underwrite/park/acquire 0、pool 125k eUSD 固定）。
   (d) `no_arb_persistent_warning` ×~700（57-85bps WETH spread を両 frozen agent が EV floor で skip）。
   **calm#1414・cdp-incident#1414（45k 完走・revert 0）では hedge が逆転優位**: calm hedge +4,218
   （T 60.0）> arb +3,205（T 40.0）、cdp hedge +8,345 > arb +5,194 — 短期 sweep の arb>hedge 傾向と
   逆。cdp では hedge の AtomicRedeem が 1 回発射（arb は direct liquityRedeem 経路）。
   calm は `no_arb_persistent_warning` ×3,267（curve→balancer WETH 乖離が ≥10 ブロック持続、
   単 leg ~689bps 観測。agent は EV floor で大部分を見送り — 未検証の残存 edge 候補）。
8. **calm/crash/lending/informed-flow #1414（45k 完走）: flow actor の gas 枯渇 + モジュール全不発**:
   crash noop −4,764 / arb +361（T 40.0）/ hedge +1,436（T 60.0）；lending noop −939 /
   arb +3,687（T 40.0）/ hedge +8,568（T 60.0）；informed-flow noop −324 / arb +633（T 40.0）/
   hedge +1,361（T 60.0）。(a) **`flow-gmx:uninformed` が gas 枯渇（4 run で再現）** — calm 31,969・
   crash 31,750・lending 31,733・informed-flow 32,002 件の `tx_submit_failed` がこの wallet の
   gmxIncrease pre-send 拒否（"cost exceeds balance"。informed-flow は ~74 分で枯渇し run の
   ~93% で GMX uninformed flow 不在、他 flow wallet は最後まで生存）。360 ブロック前提の
   flow wallet gas budget が 45k run で枯渇する upstream 運用上の制約（短 run では表れない。
   fork 側の修正対象外、長時間計測では GMX flow の寄与が失われる点に注意）。(b) 特殊モジュールが
   ほぼ不発（SP/AtomicRedeem/liq/redemption/lst、lending は crash 窓内の Aave liquidation
   rawBundle ×2/体のみ）— noop 理由は "edge below EV floor" / "no funded venue gap" が支配的。
   1 ETH funding 下でモジュール系は実質凍結傾向。(c) `no_arb_persistent_warning` は 4 run で
   多発: crash ×2,280（最長 310 連続・peak 555.5bps）/ lending ×2,169 / calm ×3,267 /
   informed-flow ×1,849（~86-140bps の pool-vs-fair 乖離が全 run 散在 — informed-flow では
   逆選択下の standing ~1% 未収穫帯。警告は probe-size 約定量ベースで、見送り原因が
   EV floor なのか別要因かは件数のみからは帰属不能）。**45k では hedge が 5/6 レジームで
   arb を逆転**（eusd のみ arb 優位）— 短期 sweep の arb>hedge 傾向とは逆の観測。
   **ただし逆転差分は +728〜+4,881 で lending のみ ~4.8k twin spread 帯域を超え、残り 4 件は
   帯域内** — 1 run/レジームでは戦略効果と実行順ジッターを分離できず、「hedge 優位」は
   方向の一致の示唆に留まり戦略帰属は不可（複数 run での検証が必要）。

## aging-45k から得られた洞察・改善点（Round 2、2026-09-29）

**戦略面**
- **長時間では hedge 構成が利く傾向**（→ **後の複製検証で棄却・検証クローズ済み**: 上の
  「hedge 逆転の複数 run 検証・確定」項参照 — 残るのは順序の傾向のみ）: 短期 sweep（arb>hedge）と
  45k（hedge が 5/6 で上位）で傾向が逆転。イベント駆動・防御/償還系の構成は run が長いほど
  機会が累積し有利になりやすい —
  エポック長で選ぶべきロスターが変わる可能性（確定には複数 run の検証が必要、メモ 8 帯域 caveat 参照）。
  **eUSD regime だけは arb のホーム**（唯一 arb 優位・T 60）— 償還経済は arb 側の領域で、
  レジーム×戦略の相性構造が裏付けられた
- **比較は twin delta（P − noop P）で**: noop P は basket β drift（crash −4,764 で
  initialValue=finalValue）なので絶対 P の比較は誤解を生む — 運用ルールとして明文化

**シミュレータ / upstream 側**
- **flow wallet の gas budget が run 長に比例していない**: 360 ブロック前提の funding で
  45k run では flow-gmx:uninformed が序盤に gas 枯渇し、**run の 87-93% で GMX uninformed
  flow が不在**（4/6 で再現）→ 長時間計測では GMX 系エッジが系統的に過小評価される。
  upstream には「run 長に応じた flow funding か top-up 機構」を要望するポイント
  （fork 修正対象外）
- **aging 計測は reconstruct sweep 上限（~1,000 ブロック）で equity-curve α を再構築できない**:
  今後も 45k 系を回すなら run 中の equity checkpoint 書き出し、または sweep 上限の引き上げが必要
- **AtomicRedeem の usdcMinOut EV bound が実深さに対して厳しすぎ**: eusd で ~13.9k fires/agent が
  ほぼ全て pre-send "Slippage" 拒否（着地 4/13,952）— sizing が流動性を過大評価し続ける設計。
  連続拒否への decay/back-off、またはプール深度連動のキャップを入れる余地

**agent 側**
- **1 ETH funding 下では特殊モジュールが実質凍結**: SP/liq/redemption/lst ほぼ不発、
  noop 理由は "edge below EV floor" 支配 — EV floor の絶対額（$50）が資金規模と非連動なので
  小資金 run では module の検証カバレッジが消える。funding 連動の floor スケーリング、または
  module 検証は専用 funding の run で回す設計にすべき
- **新エッジ候補（計測提案）**: `no_arb_persistent_warning` が 4 レジーム計 9,565 件
  （~9.5k。eusd の ~700 件を含む全 6 run では ~10.3k。乖離幅は run ごとに異なり、
  informed ~86-140bps、calm ~689bps、crash peak 555.5bps）は「probe-size では執行可能だが
  agent が取らない」持続乖離 — agent サイズで
  本当に取れるかは未検証。**警告帯を直接取る agent 変体を 1 体作って執行性を測る**のが次の
  実験として最有力（E-list 追加候補）。**「hedge 逆転」の複数 run 検証**と並ぶ優先計測
  （→ **両方実施済み**: band-taker で執行性確定 = E7、hedge 逆転は複製検証で棄却）

**プロセス**
- 子セッション産出 JSON の schema 不統一（今回 3 パターン混在 — inventory 末尾に記録）—
  並列計測の子プロンプトには出力スキーマを明記する運用に変更する

### 追試状況（2026-09-30、`verify-*` パッケージ）

- **hedge 逆転の複数 run 検証・確定**: 一般化しなかった。10k/#3030 では
  calm +73.6・lending +266（符号一致だが 45k 差分の 7.3%/5.5%）、cdp −2,134（arb 優位に反転、
  T 60 vs 40）。45k/#1515 の複製 2 本では**順位のみ再現** — calm hedge α +602 > arb +488
  （Δ +114）、lending hedge α +2,966 > arb +2,587（Δ +379）だが、差分は ~4.8k twin 帯域の
  遥か内側で #1414 lending の +4,881 超過は実行順ジッターと確定。「エポック長で hedge が
  有利」の戦略帰属は棄却 — 観測として残るのは「45k では hedge>arb の順序が崩れにくい」
  程度の傾向のみ（`verify-hedge-rev-{calm,lending}-1515-rng.json`、
  `verify-hedge-matrix-3030-rng.json`）。検証クローズ。
- **no_arb 帯の執行性計測・確定**: **帯は real edge（agent サイズで収穫可能）** —
  band-taker（往復 bundle >60bps、≤25%残高・≤2,000 USDC キャップ）が calm/crash/informed
  #1414 ×10k で α +17,302/+17,235/+18,562・全レジーム T 60、submit 1,048-1,104/run
  （完往復 1,041-1,098 + 片腿 6-7、revert 1-5）。取引の ~43-45% は負だが upside tail が
  支配的。警告件数は 31-38/run に激減（45k run の 1,849-3,267 と生件数比では ~1/60〜1/86、
  run 長差 4.5 倍を除いたブロック率では ~1/13-1/19 — 10 ブロック未満の帯を先食い）で、
  残った警告は全て
  band-taker の初回 fill **後**に発火 = 帯は刈られても再開するか 2,000 USDC キャップを
  超える。**frozen agent が拾っていない確定エッジ**として E-list 正式候補
  （`verify-noarb-band-1414-rng.json`）。※当時の「次の拡張: キャップ引き上げ・
  adverse-selection フィルタ」推奨は variants 計測で superseded（複数 base 並走のみ残存）。
- **帯の regime 普遍性（残レジーム追試・7/7 完了）**: cdp-incident α +14,303・launch +10,031・
  spike +13,449・whale +13,060・depeg-persist-eusd +12,966・vuln +12,121・
  lending-incident +13,889（全 T60、band 往復 ~1,300-2,300/run、警告 131-184 で全て
  band-taker 初回 fill 後 = 2k キャップ超の帯が残存）— calm/crash/informed と併せ
  **10/10 計測レジームで real edge を確認**。lending では WETH 売り腿在庫枯渇 +
  pre-send 拒否 1,089/3,774 legs で採り切り率が他より低下（残存帯の一部は在庫要因）;
  50.8-59.9bps の警告 34 件は taker の 60bps 床未満 = 閾値を 50bps へ下げる拡張余地。
  launch の LT00-02 は uniswap-only で帯対象外（cross-venue 前提の構造的確認）、
  vuln の一時 pool も band-taker の探索対象外（発見モジュール無し — pool 取引 6 件は全て
  ascon-arb 側：安全 4 件捕捉・閾値未満 rigged 2 件、残り rigged 4 件は dry-run 検証で回避）。
  whale の警告 150 件中 whale-print ±150 ブロック内は 23 件のみ = 帯は print 起因でなく
  flow 駆動。**depeg-eusd の新発見**: depeg 本体（eUSD ~0.9825 = −175bps）は no_arb
  監視の venue pair 対象外で band-taker の行動空間にもなく、run 全期間ほぼ未収穫 —
  帯とは別レイヤーの edge（ascon-arb は atomicRedeem 1 件着地 +1.9k のみ、578 件の
  pre-send Slippage 拒否の末）。flow-gmx 枯渇も 10k でも再現（~65-76%）— 45k 固有でなく
  1-ETH funding 下の一般制約。
- **seed ローテーション（2/2 点成立 — 帯は seed 非依存）**: calm#1515 α +14,062（T60、arb +540）
  / cdp-incident#3030 α +13,665（T60、arb +6,704）— **2 seed × 2 regime で帯の収穫可能性は
  不変**。ただし警告面は seed で大きく変動（calm 38→167、~4.4 倍）= 残存帯の大きさは seed 依存。
  （`verify-noarb-band-calm-1515-rng.json` / `verify-noarb-band-cdp-incident-3030-rng.json`）
- **cex-drift#1414 到着 — 11/11 計測レジームで real edge**: α +13,620（T60、arb +2,577、
  noop −778）、往復 2,036、警告 160（114 >60bps、WETH 136/WBTC 24、最大 80 連続ブロック）。
  cexDrift イベント 4/4 観測。警告 window の 105/109 に band-taker bundle が含まれ、
  ≥20 連続の 43 window は全て窓内で帯が再開 — **帯の再開速度 > probe の採り切り速度**
  （anchor 移動型でも real edge、quote の幻ではない）。duplicate submission 10 件（calm#1515
  に続き再現 — band-taker 送信側の再現性 anomaly）、片腿 10 件、gmx flow 枯渇 ~68%
  （`verify-noarb-band-cex-drift-1414-rng.json`）。残り拡張計測:
  variants・E8・E1 は全て到着済み（E8/E1 は各節、variants は次項）。
- **band-taker variants 到着（calm#1414 ×2 run）— 拡張計測の結論**: `band-taker-wide`
  （notional 2k→10k・probe 0.1→0.5 base、25% 残高維持）α **+19,166.58**（T60、1,010 bundle・
  警告 39 全て初回 fill 後）— baseline +17,301.57 比 **+1,865 だが ~4.8k jitter 帯域内で
  「キャップ引き上げでさらに取れる」は確定不能**（ただし 10k キャップでも帯は再開残存 =
  残余帯はキャップ引き上げでは採り切れない規模）。`band-taker-filter`（同キャップ＋
  (base, buyVenue→sellVenue) で ≥2 連続観測の持続性フィルタ）α **+11,175.39**（T60、
  bundle は逆に増加 1,863 vs 同 seed 先行 run の 1,064・警告 181）= **−6,126 で jitter 帯域超の悪化 → 棄却**。
  勝率は excess-vs-noop interval ベースで 96.4% に上がるが、raw interval ベースの負け率は
  ~47.6% で **whipsaw 自体は除去されていない** — 実態は「参入が 1 obs 遅れ＋持続帯へ再発火
  し続ける」ため bundle 逆増・margin 薄化（transient 帯の利益の厚い部分を遅延で逃す）。
  （`verify-noarb-band-variants-1414-rng.json`）
  **再現性 anomaly（修正済み）**: band-taker の duplicate submission（同一 bundleId の
  ~2s 再送）が calm#1515 17 件・cex-drift 10 件・cdp#3030 10 件と 3 run 連続 — intervalMs
  tick が新ブロック前に同一 observation で再発火し同じ bundle を再送するのが原因。
  band-taker 系 3 agent + recovery-taker に `obs.blockNumber` dedupe を追加して修正
  （`verify-noarb-band-{cdp-incident,launch,spike,whale,depeg-persist-eusd,vuln}-1414-rng.json`）。

## 優先順位
1. **E7（no_arb 帯）**（検証確定・実装推奨。12/12 計測で α +10k-18.6k・seed 非依存。variants で方向確定: キャップ引き上げは採り切れず・フィルタは悪化 → **現行 probe 設計のまま実装が正解**。dup submission bug は obs dedupe で修正済み）
2. **E8（depeg dislocation）**（執行性検証済み・薄い。fee ratchet がゲートで α +149。stale-oracle 副 edge の計量化が残課題 — redeemer の usdcMinOut/$15 floor を oracle 差連動にする改良余地）
3. **E1**（spot 版は crash#1414 で計測・**棄却寄り**: recovery-taker α −203。hold-entry で executable quote が crashed fair より ~17-21% 高い = dip 買いは回復でなく venue-lag を支払う。残課題は GMX long leg / quote-vs-fair 入場フィルタ）
4. **E4**（軽微、即）
5. **E3**（解決済み — upstream ADR 0027）
6. **E2**（E1 配管流用で計測）
7. E5 見送り
