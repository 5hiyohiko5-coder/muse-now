# 匿名一斉公開

Cloudflare Workers + D1 で動く、匿名文章の一斉公開アプリです。

- 主催者だけが管理パスワードで部屋を作成できます。
- 参加者は部屋リンク／QRコードから、登録なしで匿名投稿できます。
- 公開前は文章をAPIでも返しません。送信済み人数だけを表示します。
- 主催者が一斉公開すると、順番をシャッフルした匿名カードを表示します。
- 部屋は作成から24時間後に自動削除されます。

## ローカル確認

```bash
npm install
npx wrangler d1 execute anonymous-reveal --local --file=schema.sql
npx wrangler dev  # .dev.vars に ADMIN_PASSWORD を書いておく
```

本番では `ADMIN_PASSWORD` を Cloudflare の secret として設定します。パスワードをコードやGitに書かないでください。

## 本番デプロイ（APIトークンを渡さない方法・推奨）

費用は0円です。無料枠だけで運用し、有料プランへの切り替えは行いません。

1. このフォルダをGitHubリポジトリに入れる（`.dev.vars` は `.gitignore` 済みで入りません）
2. Cloudflareダッシュボード → Workers & Pages → Create application → GitHub を選び、そのリポジトリを接続する（Workers Builds）
3. デプロイが自動で走る。D1データベースは `wrangler.toml` に `database_id` が無いため自動作成され、テーブルも初回アクセス時に自動作成される
4. デプロイ後、Workerの Settings → Variables and Secrets で `ADMIN_PASSWORD` を secret として自分で設定する（誰にも渡さない）

この方法では、Workers Scripts Edit / D1 Edit のAPIトークンを作って渡す必要がありません。以後の更新も、GitHubへpushすれば自動で再デプロイされます。
