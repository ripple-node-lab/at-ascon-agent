# 運営への確認質問: flowRelay の wallet レーンが「新ブロックで注文ゼロ」のとき旧注文を送信し続ける件

upstream sync（PR #192、30 コミット）のレビューで検出された候補です。`core/` 側（運営コード）のため我々の fork では直さず、意図仕様か確認したく質問します。

## 観測したコードパス

- 対象: `core/src/realtime/flowRelay.ts` の `push(round, items)`（:92-110）
- 変更意図（コミット `fbf0ace0` "flow: send only the newest orders, from each wallet on its own"）は「ウォレットごとの新しい注文だけを送る」ですが、実装は **新しい注文が届いたウォレットだけ** `lane.waiting` を置き換えます
- 結果: ブロック N で wallet A に注文が溜まり、ブロック N+1 で wallet A の注文がゼロ（価格差が解消して flow が止んだ等）の場合、wallet A の `lane.waiting` は残ったまま → `drain` の `maxAgeBlocks` 以内なら N+1 以降も旧注文が送信され続けます
- つまり「そのブロックに注文を出さないと flow が判断した」状態でも、最大 `maxAgeBlocks` ブロック遅れて旧注文が市場に届きます

## 影響

- flow（背景取引）が経済条件を過ぎた注文を遅れて送る → 市場の価格発見が flow の意図より長く歪む可能性。`maxAgeBlocks` が小さければ影響は限定的ですが、意図した仕様かどうかが読み取れません
- 対案としては「push の byWallet に存在しないウォレットの waiting をクリアする」= 最新ブロックの注文集合を状態として扱う実装になります

## 確認したいこと

1. 現行の「新注文があるウォレットだけ置換」は意図した仕様ですか？（= ゼロ注文ブロックは「旧注文維持」の意味）
2. 意図であれば `maxAgeBlocks` の想定値はどれくらいですか？古い注文が届く上限を知りたいです
3. 意図でなければ、我々側で修正 PR を upstream に出すより、運営側で直して頂く方が良いでしょうか？（upstream への直接 PR はしない運用のため）

※ devnet/本番のどちらの flow リレーがこのコードパスを通るか（coordinator 内 or gateway 側）も合わせて確認できると助かります。
