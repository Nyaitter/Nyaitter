# 実績バッジを管理する

Nyaitter サーバーと同じホストで、サーバーの管理アカウントから実行します。

```bash
nscli reward-badge grant '#1234' '_Poster_'
nscli reward-badge grant '#1234' '_Poster_' --apply
nscli reward-badge revoke '#1234' 'reward:first_post' --apply
```

最初に `--apply` なしで、対象のユーザーIDとバッジ名を確認します。複数のバッジが同じ名前のときは、バッジIDを指定します。

扱えるのは実績バッジだけです。在籍バッジは実際の登録日から計算され、節目を迎えていないアカウントには付与できません。取り消した実績は自動で復活せず、もう一度付与すると取り消しが解除されます。プロフィールに表示するかは本人が選びます。

`nscli nyax-user grant '#1234' --apply` は、`reward-badge grant` で `NyaXUser` を指定するのと同じです。利用条件は [NyaXUser バッジ](./nyax-user-badge.md) を参照してください。
