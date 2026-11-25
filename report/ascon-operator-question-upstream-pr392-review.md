# 運営への確認質問: upstream PR #386-#392 レビュー指摘3件

upstream sync PR #218 の Devin Review で検出された候補です。対象は `docs/`・`test/`・`sdk-py/`・`sdk/` の upstream コードなので、fork 側では直さず、意図仕様か確認したい項目として記録します。

## 1. Python agent への契約アドレス受け渡し

`docs/guide/python-agents.md` は Python 側の venue/token constants を案内しますが、practice devnet の自己ホスト起動では manifest から読んだ契約アドレスが Python プロセスの環境変数へ渡らない可能性があります。Python agent は manifest のアドレスをどう読む想定でしょうか。

## 2. gas 指定検査と未定義 gas

`test/estimateGasBlockTag.test.ts` は runtime send path の gas estimation を `latest` に固定する意図に見えますが、`sdk/src/chain.ts` には `gas: tx.gas` が undefined のまま残る経路（外部チェーンへの資金配布）があり、そこでは viem の暗黙 estimation が残ります。この経路だけ例外的に pending/default estimation を許容する意図でしょうか。意図ならテストかコメントで明示されると助かります。

## 3. Python constants 読み込み時の例外型

`sdk-py/eris/constants.py` のアドレス表読み込みで、権限エラーや UTF-8 decode エラーはガイドが示す `ConstantsError` ではなく元例外が伝わります。`ConstantsError` に統一する想定か、呼び出し側が元例外も扱う想定か確認したいです。

## 確認したいこと

1. 上記3件は意図仕様ですか、それとも upstream 側で修正予定の方がよい軽微な問題ですか。
2. 修正する場合、次回の upstream 更新に含めていただく形で問題ないでしょうか。fork 側では upstream ファイルを変更しない運用のため、こちらでは手を入れていません。
