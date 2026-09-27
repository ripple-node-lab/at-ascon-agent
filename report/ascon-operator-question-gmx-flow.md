# 運営への確認質問: 背景フロー actor の gas 残高枯渇について

ローカルのエージング計測中に環境側の挙動として観測した事象です。本番（11/1-11/7）で同様のことが起きるか・起きた場合の影響範囲を確認したく、背景と併せて質問します。

## 観測した事象

- 対象: `informed-flow` レジーム、seed 1414、45,000 ブロック連続 run（`--seconds 0`、blockTimeSec=2、約 25 時間）
- 事象: 背景フロー actor `flow-gmx:uninformed` が run 開始から約 2,300 ブロック（全体の ~5% 地点）で gas 用 ETH 残高を枯渇させ、以降の全 submit が `tx_submit_failed` となりました（run 終了時点で累計 ~7,400 件）。つまり **run の ~95% の期間、GMX venue への背景フローが完全に停止**していた状態です
- 他の flow actor（uniswap/balancer/curve の uninformed・informed、aave actor）は全て最後まで健在でした。GMX 系のみが枯渇しました
- エージェント側には異常なし（decide エラー・自前 tx の revert とも累積 0）

## コードから読み取れる背景

- flow actor の ETH 資金は run 開始時に 1 回だけ配布されます（`core/src/realtime/coordinator.ts` の `fundWallet` 呼び出し、`isFlow` 分岐で `config.flowEthWei`）
- 配布額の既定値は `funding.flowEthWei`（env `ERIS_FLOW_ETH_WEI`、既定 1,000 ETH／ウォレット）
- コードコメントにも「a dry flow bot removes market activity from everyone」（flow bot が枯れると全員から市場活動が失われる）とあり、設計上も flow の持続は前提になっているようです
- GMX 系の発注は DEX swap 系より 1 件あたりの gas が重い（order 作成＋keeper 経由の実行）ため、同じ ETH 予算でも先に枯渇し得る構造と推測しています

## 確認したいこと

1. **本番の epoch 実行環境では、flow actor の gas 資金（`flowEthWei` 相当）は epoch ごとに再配布されますか？** 世界リセットのたびに初期配布されるなら、1 epoch = 360 ブロック程度では枯渇しないはずですが、念のため確認したいです
2. 仮に epoch 途中で枯渇し得る場合、**その venue の市場深度・価格発見は失われたまま残りの epoch を採点**される認識で合っていますか？（GMX 依存の戦略は成立しなくなります）
3. devnet（9/28〜）でも同じ資金設定ですか？同一であれば devnet 期間中に実測で確認できるので助かります

※ 我々のエージェントは GMX への依存を持たない設計のため、これは戦略上の問題ではなく、環境健全性としての確認です（枯れた venue があると全参加者の市場が変わるため）。
