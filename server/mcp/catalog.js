'use strict';

const { requiredScopesFor } = require('../middleware/appScopeGuard');

// Explicit public surface: ID, method, path, registry auth, effect, summary, fields.
// ! marks required fields. GET uses query parameters, other methods use JSON bodies.
// New REST routes never become tools merely by being registered.
const definitions = [
  ['users_me', 'GET', '/auth/me', 'required', 'read', '認証したアカウントのプロフィールを確認'],
  ['users_status', 'GET', '/users/me/status', 'required', 'read', '自分の利用状態'],
  ['users_reputation_summary', 'GET', '/users/me/reputation/summary', 'required', 'read', '自分の信頼とリスクの内訳'],
  ['users_reputation_factors', 'GET', '/users/me/reputation/factors', 'required', 'read', '自分の信頼とリスクに影響している要素', 'axis category limit:integer cursor'],
  ['users_mutes', 'GET', '/users/me/mutes', 'required', 'read', 'ミュート中ユーザーの一覧取得'],
  ['users_blocks', 'GET', '/users/me/blocks', 'required', 'read', 'ブロック中ユーザーの一覧取得'],
  ['users_search', 'GET', '/users/search', 'optional', 'read', 'ユーザー検索', '!q limit:integer cursor offset:integer'],
  ['users_recommended', 'GET', '/users/recommended', 'optional', 'read', 'おすすめユーザー一覧の取得'],
  ['users_get', 'GET', '/users/:userId', 'optional', 'read', 'ユーザープロフィール詳細の取得'],
  ['users_groups', 'GET', '/users/:userId/groups', 'optional', 'read', 'プロフィールの所属グループ一覧の取得', 'limit:integer offset:integer'],
  ['users_bulk', 'GET', '/users', 'optional', 'read', '複数ユーザーIDの一括プロフィール取得', '!ids'],
  ['users_presence', 'POST', '/users/presence', 'optional', 'read', '複数ユーザーのアクティブステータス取得', '!user_ids:array'],
  ['users_counts', 'GET', '/users/:userId/counts', 'optional', 'read', 'ユーザーのカウント情報取得'],
  ['users_media', 'GET', '/users/:userId/media', 'optional', 'read', 'ユーザーの投稿メディア一覧取得', 'limit:integer cursor offset:integer type'],
  ['users_scheduled', 'GET', '/users/:userId/scheduled', 'required', 'read', '本人の予約済み投稿一覧取得', 'limit:integer offset:integer'],
  ['users_is_locked', 'GET', '/users/:userId/is-lock', 'optional', 'read', 'ユーザーの鍵垢状態確認'],
  ['users_follow', 'POST', '/users/:userId/follow', 'required', 'write', 'ユーザーのフォロー/フォロー解除'],
  ['users_block', 'POST', '/users/:userId/block', 'required', 'write', 'ユーザーのブロック/ブロック解除（切り替え）'],
  ['users_mute', 'POST', '/users/:userId/mute', 'required', 'write', 'ユーザーのミュート/ミュート解除（切り替え）'],
  ['users_likes', 'GET', '/users/:userId/likes', 'optional', 'read', 'ユーザーがいいねした投稿一覧・検索', 'limit:integer offset:integer q cursor'],
  ['users_stars', 'GET', '/users/:userId/stars', 'optional', 'read', 'ユーザーがブックマークした投稿一覧・検索', 'limit:integer offset:integer q cursor'],
  ['users_followers', 'GET', '/users/:userId/followers', 'optional', 'read', 'ユーザーのフォロワー一覧・検索', 'limit:integer offset:integer q cursor'],
  ['users_following', 'GET', '/users/:userId/following', 'optional', 'read', 'ユーザーのフォロー中一覧・検索', 'limit:integer offset:integer q cursor'],
  ['users_friends', 'GET', '/users/:userId/friends', 'optional', 'read', 'ユーザーのフレンド一覧・検索', 'limit:integer offset:integer q cursor'],
  ['users_posts', 'GET', '/users/:userId/posts', 'optional', 'read', 'ユーザーの投稿一覧取得', 'limit:integer cursor offset:integer mode'],
  ['users_pin', 'GET', '/users/:userId/pin', 'optional', 'read', 'ユーザーの固定投稿一覧取得'],
  ['users_update', 'PUT', '/users/me', 'required', 'write', '自分のプロフィールと設定を編集（ログイン設定は対象外）', 'name bio header_image icon_data handle_id settings:object'],

  ['stages_list', 'GET', '/calls/stages', 'optional', 'read', '参加可能なステージを検索', 'query offset:integer'],
  ['stages_create', 'POST', '/calls/stages', 'optional', 'write', 'ステージを開始、または scheduled_at で予約する', '!name description scheduled_at visibility group_id invite_ids:array speaker_ids:array allow_guest_join:boolean'],
  ['stages_live', 'GET', '/calls/stages/live', 'required', 'read', 'フォロー中の配信中ステージを取得'],
  ['stages_get', 'GET', '/calls/stages/:id', 'optional', 'read', 'ステージの情報・参加者を確認（音声接続なし）'],
  ['stages_update', 'PATCH', '/calls/stages/:id', 'optional', 'destructive', 'ステージを開始・終了、またはスピーカーや招待対象を更新', 'status speaker_ids:array invite_ids:array allow_guest_join:boolean allow_hand_raise:boolean allow_reactions:boolean'],

  ['calls_dm', 'GET', '/calls/dm/:id', 'required', 'read', 'DM通話の参加者と通話状態を確認（音声接続なし）'],

  ['imposters_list', 'GET', '/imposters', 'required', 'read', '承認済みアカウントで管理できるインポスター一覧'],
  ['imposters_create', 'POST', '/imposters', 'required', 'write', 'インポスターを作成', '!name'],
  ['imposters_add_member', 'POST', '/imposters/:imposterId/members', 'required', 'write', 'インポスター共同運用者を追加', '!user_id:integer role'],
  ['imposters_update_member', 'PATCH', '/imposters/:imposterId/members/:memberId', 'required', 'destructive', '共同運用者のロールを変更', '!role'],
  ['imposters_remove_member', 'DELETE', '/imposters/:imposterId/members/:memberId', 'required', 'destructive', '共同運用者を削除'],
  ['imposters_delete', 'DELETE', '/imposters/:imposterId', 'required', 'destructive', '所有するインポスターを削除'],

  ['connect_list', 'GET', '/connect/instances', 'required', 'read', 'インスタンス一覧の取得', 'limit:integer offset:integer query ref tag'],
  ['connect_create', 'POST', '/connect/instances', 'required', 'write', 'インスタンスの作成', '!name type max_participants:integer tags:array memory group_id ref'],
  ['connect_mine', 'GET', '/connect/instances/mine', 'required', 'read', '参加中インスタンス一覧の取得', 'limit:integer offset:integer'],
  ['connect_get', 'GET', '/connect/instances/:instanceId', 'required', 'read', 'インスタンス詳細の取得'],
  ['connect_update', 'PATCH', '/connect/instances/:instanceId', 'required', 'write', 'インスタンス情報の更新', 'name ref type max_participants:integer group_id tags:array'],
  ['connect_memory', 'GET', '/connect/instances/:instanceId/memory', 'required', 'read', 'インスタンスの Memory の取得'],
  ['connect_save_memory', 'PUT', '/connect/instances/:instanceId/memory', 'required', 'write', 'インスタンスの Memory の保存', '!memory'],
  ['connect_close', 'DELETE', '/connect/instances/:instanceId', 'required', 'destructive', 'インスタンスの終了'],
  ['connect_join', 'POST', '/connect/instances/:instanceId/join', 'required', 'write', 'インスタンスへの参加'],
  ['connect_leave', 'POST', '/connect/instances/:instanceId/leave', 'required', 'destructive', 'インスタンスからの退出'],
  ['connect_invite', 'POST', '/connect/instances/:instanceId/invites', 'required', 'write', 'インスタンスへの招待', '!user_ids:array'],
  ['connect_cancel_invite', 'DELETE', '/connect/instances/:instanceId/invites/:userId', 'required', 'destructive', 'インスタンスへの招待の取り消し'],
  ['connect_remove_participant', 'DELETE', '/connect/instances/:instanceId/participants/:userId', 'required', 'destructive', '自分がホストのインスタンスから参加者を退出させる'],

  ['decorations_create', 'POST', '/decorations', 'required', 'write', '文章を装飾する。指定した本文を装飾サービスに送信', '!text !direction !decorations:array'],

  ['dm_list', 'GET', '/dm', 'required', 'read', 'DMグループ一覧の取得', 'limit:integer offset:integer'],
  ['dm_unread', 'GET', '/dm/unread', 'required', 'read', 'DM全体の未読件数取得'],
  ['dm_unread_counts', 'GET', '/dm/unread-counts', 'required', 'read', 'DMグループごとの未読件数マップ取得'],
  ['dm_find', 'GET', '/dm/find', 'required', 'read', '指定ユーザーとの1対1 DMグループの検索', '!user_id:integer'],
  ['dm_create', 'POST', '/dm', 'required', 'write', '新規DMグループの作成', '!member:array title'],
  ['dm_get', 'GET', '/dm/:dmId', 'required', 'read', 'DM履歴を未読のまま取得。暗号化された本文は復号しない', 'limit:integer before'],
  ['dm_update', 'PUT', '/dm/:dmId', 'required', 'destructive', 'DMのタイトル・アイコン・メンバーを変更。member は全メンバーを指定', 'title member:array icon_data state_version'],
  ['dm_delete_message', 'DELETE', '/dm/:dmId/messages/:messageId', 'required', 'destructive', 'DMメッセージの削除'],
  ['dm_edit_message', 'PATCH', '/dm/:dmId/messages/:messageId', 'required', 'write', '自分のメッセージを編集。content または暗号化済み e2e を指定', 'content e2e:object state_version'],
  ['dm_add_reaction', 'POST', '/dm/:dmId/messages/:messageId/reactions', 'required', 'write', 'DMメッセージに絵文字リアクションを付ける', '!reaction'],
  ['dm_remove_reaction', 'DELETE', '/dm/:dmId/messages/:messageId/reactions', 'required', 'destructive', 'DMメッセージの絵文字リアクションを外す', '!reaction'],
  ['dm_send', 'POST', '/dm/:dmId/messages', 'required', 'write', 'DMに送信。返信は message.reply_to、重複防止は request_id を使う', '!message:object request_id'],
  ['dm_accept', 'POST', '/dm/:dmId/accept', 'required', 'write', 'DMグループ招待の受諾'],
  ['dm_decline', 'POST', '/dm/:dmId/decline', 'required', 'destructive', 'DMグループ招待の拒否'],
  ['dm_mark_read', 'POST', '/dm/:dmId/read', 'required', 'write', 'DMを指定メッセージまで既読にする。省略時はすべて既読にする', 'message_id'],
  ['dm_leave', 'POST', '/dm/:dmId/leave', 'required', 'destructive', 'DMグループからの脱退'],

  ['docs_list', 'GET', '/docs', 'none', 'read', '利用可能な公式ドキュメント一覧の取得'],
  ['docs_get', 'GET', '/docs/:docId', 'none', 'read', '指定したドキュメントの詳細・本文取得'],

  ['groups_list', 'GET', '/groups', 'optional', 'read', 'グループ一覧の検索・取得', 'limit:integer offset:integer query'],
  ['groups_create', 'POST', '/groups', 'required', 'write', '新規グループの作成', '!name description visibility category icon_data header_image'],
  ['groups_mine', 'GET', '/groups/mine', 'required', 'read', '所属グループ一覧の取得', 'limit:integer offset:integer'],
  ['groups_invites', 'GET', '/groups/invites/mine', 'required', 'read', '自分宛てのグループ招待状一覧取得', 'limit:integer offset:integer'],
  ['groups_respond_invite', 'POST', '/groups/invites/:inviteId/respond', 'required', 'write', 'グループ招待に accept または decline で応答', '!decision'],
  ['groups_get', 'GET', '/groups/:groupId', 'optional', 'read', 'グループ詳細情報の取得'],
  ['groups_update', 'PATCH', '/groups/:groupId', 'required', 'write', 'グループ基本情報の更新', 'name description icon_data header_image visibility'],
  ['groups_join', 'POST', '/groups/:groupId/join', 'required', 'write', 'グループへの参加・参加申請'],
  ['groups_leave', 'POST', '/groups/:groupId/leave', 'required', 'destructive', 'グループからの脱退'],
  ['groups_invite', 'POST', '/groups/:groupId/invites', 'required', 'write', 'グループへの招待状作成', '!user_id:integer'],
  ['groups_join_requests', 'GET', '/groups/:groupId/join-requests', 'required', 'read', 'グループ参加申請一覧の取得', 'status limit:integer offset:integer'],
  ['groups_respond_request', 'POST', '/groups/:groupId/join-requests/:requestId/respond', 'required', 'write', 'グループ参加申請に approve または decline で応答', '!decision'],
  ['groups_roles', 'GET', '/groups/:groupId/roles', 'required', 'read', 'グループロール一覧の取得'],
  ['groups_members', 'GET', '/groups/:groupId/members', 'required', 'read', 'グループメンバー一覧。qは表示名と数値IDの文字通りの部分検索。has_moreとnext_offsetで次ページを取得', 'status q limit:integer offset:integer'],
  ['groups_posts', 'GET', '/groups/:groupId/posts', 'required', 'read', 'グループ内タイムライン投稿一覧の取得', 'limit:integer before_id:integer cursor offset:integer author_id:integer sub_type order mode'],

  ['hub_emoji_sets', 'GET', '/hub/emoji-sets', 'optional', 'read', 'CustomEmojiセット一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_my_emoji', 'GET', '/hub/me/emoji', 'required', 'read', '自分のCustomEmojiセット一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_liked_emoji', 'GET', '/hub/me/emoji/liked', 'required', 'read', 'いいねしたCustomEmojiセット一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_pocket', 'GET', '/hub/me/pocket', 'required', 'read', 'Pocketの絵文字セットID一覧の取得'],
  ['hub_pocket_add', 'POST', '/hub/me/pocket', 'required', 'write', 'Pocketへの絵文字セットの追加', '!set_ids:array'],
  ['hub_pocket_remove', 'DELETE', '/hub/me/pocket/:setId', 'required', 'destructive', 'Pocketからの絵文字セットの削除'],
  ['hub_pocket_emoji', 'GET', '/hub/me/pocket/emoji', 'required', 'read', 'Pocketの絵文字セット一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_emoji_lookup', 'POST', '/hub/emoji-sets/lookup', 'optional', 'read', 'CustomEmojiセットのID指定取得', '!ids:array'],
  ['hub_emoji_get', 'GET', '/hub/emoji-sets/:setId', 'optional', 'read', 'CustomEmojiセットの取得'],
  ['hub_emoji_create', 'POST', '/hub/emoji-sets', 'required', 'write', 'CustomEmojiセットの作成', '!id !name !emojis:array summary creditSuffix'],
  ['hub_emoji_update', 'PUT', '/hub/emoji-sets/:setId', 'required', 'write', 'CustomEmojiセットの更新', '!name !emojis:array summary creditSuffix'],
  ['hub_emoji_delete', 'DELETE', '/hub/emoji-sets/:setId', 'required', 'destructive', 'CustomEmojiセットの削除'],
  ['hub_emoji_like', 'POST', '/hub/emoji-sets/:setId/like', 'required', 'write', 'CustomEmojiセットのいいね切り替え'],
  ['hub_themes', 'GET', '/hub/themes', 'optional', 'read', 'テーマ一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_theme_get', 'GET', '/hub/themes/:themeId', 'optional', 'read', 'テーマの取得'],
  ['hub_my_themes', 'GET', '/hub/me/theme', 'required', 'read', '自分のテーマ一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_liked_themes', 'GET', '/hub/me/theme/liked', 'required', 'read', 'いいねしたテーマ一覧の取得', 'sort q limit:integer offset:integer'],
  ['hub_theme_create', 'POST', '/hub/themes', 'required', 'write', 'テーマの作成', '!name !colors:object summary creditSuffix'],
  ['hub_theme_update', 'PUT', '/hub/themes/:themeId', 'required', 'write', 'テーマの更新', '!name !colors:object summary creditSuffix'],
  ['hub_theme_delete', 'DELETE', '/hub/themes/:themeId', 'required', 'destructive', 'テーマの削除'],
  ['hub_theme_like', 'POST', '/hub/themes/:themeId/like', 'required', 'write', 'テーマのいいね切り替え'],

  ['notes_create', 'POST', '/posts/:postId/notes', 'required', 'write', 'コミュニティノートの作成', '!content sources:array reasons:array'],
  ['notes_list', 'GET', '/posts/:postId/notes', 'required', 'read', 'コミュニティノート一覧の取得', 'limit:integer offset:integer'],
  ['notes_bulk', 'POST', '/notes/bulk', 'required', 'read', 'コミュニティノートの一括取得', '!post_ids:array'],
  ['notes_reason_tags', 'GET', '/notes/reason-tags', 'required', 'read', 'コミュニティノートの評価理由タグ定義の取得', 'side'],
  ['notes_rate', 'POST', '/notes/:noteId/ratings', 'required', 'write', 'コミュニティノートの評価', '!helpful:boolean reasons:array'],
  ['notes_delete', 'DELETE', '/notes/:noteId', 'required', 'destructive', 'コミュニティノートの削除'],

  ['notifications_send', 'POST', '/notifications', 'required', 'write', '自分の投稿やDMに紐づいた許可済みの通知を送信', '!recipient_id:integer !type !target:object'],
  ['notifications_list', 'GET', '/notifications', 'required', 'read', '通知一覧の取得', 'limit:integer cursor offset:integer since types from_user_ids grouped:boolean'],
  ['notifications_unread', 'GET', '/notifications/unread', 'required', 'read', '未読通知件数の取得'],
  ['notifications_mark_read', 'PUT', '/notifications/:id/read', 'required', 'write', '個別通知の既読化'],
  ['notifications_mark_clicked', 'PUT', '/notifications/:id/clicked', 'required', 'write', '個別通知のクリック済みマーク'],
  ['notifications_delete', 'DELETE', '/notifications/:id', 'required', 'destructive', '個別通知の削除'],
  ['notifications_read_group', 'PUT', '/notifications/read-group', 'required', 'write', 'グループ内の通知を既読にする', '!notification_ids:array'],
  ['notifications_read_by_post', 'PUT', '/notifications/read-by-post', 'required', 'write', 'ポストに紐づく通知の既読化', '!post_id:integer'],
  ['notifications_read_all', 'PUT', '/notifications/read-all', 'required', 'destructive', 'すべての通知の一括既読化'],
  ['notifications_click_all', 'PUT', '/notifications/click-all', 'required', 'destructive', 'すべての通知の一括クリック済み化'],

  ['posts_embed', 'GET', '/oembed', 'none', 'read', '投稿 URL からの oEmbed 埋め込みメタデータ取得', '!url'],
  ['posts_create', 'POST', '/posts', 'required', 'write', '投稿・返信・引用・予約。content、attachments、repost_to のいずれかが必要', 'content attachments:array mask:boolean mask_reason lock:boolean group_id group_announcement:boolean scheduled_at reply_to:integer repost_to:integer reply_control client_nonce'],
  ['posts_timeline', 'GET', '/posts', 'optional', 'read', 'おすすめ・フォロー中・相互フォロー・お知らせのタイムライン（全体Recentは廃止）', 'limit:integer since_id:integer cursor before_id:integer offset:integer tab order include_stages:boolean include_notes:boolean'],
  ['posts_trending', 'GET', '/posts/trending', 'optional', 'read', 'トレンド投稿一覧の取得', 'limit:integer'],
  ['posts_search', 'GET', '/posts/search', 'optional', 'read', '投稿キーワード検索', '!q limit:integer offset:integer cursor before_id:integer'],
  ['posts_recommended', 'GET', '/posts/recommended', 'optional', 'read', 'おすすめ投稿一覧の取得', 'limit:integer offset:integer cursor before_id:integer include_stages:boolean include_notes:boolean'],
  ['posts_recommended_head', 'POST', '/posts/recommended/head', 'optional', 'read', 'おすすめの先頭に追加する投稿を取得', 'limit:integer present_ids:array seen:array'],
  ['posts_page', 'GET', '/posts/page', 'optional', 'read', '投稿一覧・絞り込み検索。mode は timeline、recommended、search、profile、ids など。全体Recentは廃止、timelineのtabはforyou/following/friends/announce', 'mode tab limit:integer since_id:integer cursor before_id:integer offset:integer user_id:integer sub_type pin_id:integer ids order q liked:boolean bookmarked:boolean include_stages:boolean include_notes:boolean'],
  ['posts_ids', 'GET', '/posts/ids', 'optional', 'read', 'おすすめ・フォロー中・相互フォロー・お知らせの投稿ID一覧取得', 'tab limit:integer cursor offset:integer'],
  ['posts_trending_hashtags', 'GET', '/posts/trending-hashtags', 'optional', 'read', 'トレンドハッシュタグ・キーワード取得', 'limit:integer type'],
  ['posts_search_hashtags', 'GET', '/posts/hashtags/search', 'optional', 'read', 'ハッシュタグの前方一致検索', '!q limit:integer'],
  ['posts_hydrate', 'POST', '/posts/hydrate', 'optional', 'read', '投稿IDリストから投稿オブジェクトを一括生成', '!post_ids:array'],
  ['posts_metrics', 'POST', '/posts/metrics', 'optional', 'read', '投稿IDリストのメトリクス一括取得', '!post_ids:array'],
  ['posts_thread', 'GET', '/posts/:id/thread', 'optional', 'read', '親投稿から返信のツリーを取得', 'limit:integer offset:integer cursor order list_limit:integer'],
  ['posts_record_view', 'POST', '/posts/:id/detail-view', 'optional', 'write', '投稿の詳細閲覧の記録'],
  ['posts_get', 'GET', '/posts/:id', 'optional', 'read', '個別投稿の取得', 'include_notes:boolean'],
  ['posts_replies', 'GET', '/posts/:id/replies', 'optional', 'read', '個別投稿のリプライ一覧取得', 'limit:integer order cursor offset:integer'],
  ['posts_related', 'GET', '/posts/:id/related', 'optional', 'read', '関連ポストの取得', 'limit:integer offset:integer cursor'],
  ['posts_like', 'POST', '/posts/:id/like', 'required', 'write', '投稿のいいねを切り替え（再実行で状態が戻る）'],
  ['posts_star', 'POST', '/posts/:id/star', 'required', 'write', '投稿のスターを切り替え（再実行で状態が戻る）'],
  ['posts_delete', 'DELETE', '/posts/:id', 'required', 'destructive', '個別投稿の削除'],
  ['posts_activity', 'GET', '/posts/:id/activity', 'optional', 'read', '投稿のアクティビティ情報取得'],
  ['posts_quotes', 'GET', '/posts/:id/quotes', 'optional', 'read', '投稿の引用ポスト一覧取得', 'limit:integer offset:integer'],
  ['posts_reposts', 'GET', '/posts/:id/reposts', 'optional', 'read', '投稿のリポスト一覧取得', 'limit:integer offset:integer'],
  ['posts_likes', 'GET', '/posts/:id/likes', 'optional', 'read', '投稿にいいねしたユーザー一覧取得', 'limit:integer offset:integer'],
  ['posts_repost', 'POST', '/posts/:id/repost', 'required', 'write', 'リポストの切り替え'],
  ['posts_pin', 'POST', '/posts/:id/pin', 'required', 'write', 'プロフィールへの投稿の固定を切り替え'],
  ['posts_dislike', 'POST', '/posts/:id/dislike', 'required', 'write', '投稿への低評価'],
  ['posts_edit', 'PUT', '/posts/:id', 'required', 'write', '個別投稿の編集・更新', 'content attachments:array mask:boolean mask_reason lock:boolean reply_control'],

  ['polls_get', 'GET', '/polls/:pollId', 'optional', 'read', '投票データの取得'],
  ['polls_vote', 'POST', '/polls/:pollId/vote', 'required', 'write', '投票の実行', '!option_ids:array other_text'],

  ['ranking_daily', 'GET', '/ranking/daily/:scope/:metric', 'required', 'read', '日次ランキング・自分の順位・7日間の推移'],
  ['ranking_me', 'GET', '/ranking/me', 'required', 'read', '自分のランキング順位の取得'],
  ['ranking_get', 'GET', '/ranking/:type', 'none', 'read', '指定した項目のランキング上位ユーザー一覧取得', 'limit:integer'],

  ['reports_create', 'POST', '/reports', 'required', 'write', '不適切な投稿またはユーザーの通報・報告', '!target_kind !target_id !description'],

  ['rules_get', 'GET', '/rules', 'none', 'read', 'コミュニティルール・利用規約テキストの取得'],

  ['spaces_get', 'GET', '/spaces/:spaceId', 'optional', 'read', 'スペース詳細の取得'],
  ['spaces_update', 'PATCH', '/spaces/:spaceId', 'required', 'write', 'スペース情報の更新', 'name description iconData headerImage visibility group_id'],
  ['spaces_leave', 'POST', '/spaces/:spaceId/leave', 'required', 'destructive', 'スペースからの退出'],

  ['server_status', 'GET', '/status', 'none', 'read', 'サーバーの稼働状態・制限値・認証プロバイダー設定の取得'],

  ['translate_text', 'POST', '/translate', 'required', 'write', 'text または texts を翻訳サービスに送信', 'text texts:array !target_language source_language'],

  ['ui_summary', 'GET', '/ui/summary', 'required', 'read', 'ナビゲーション用の未読カウントサマリーの取得'],

  ['uploads_create', 'POST', '/uploads', 'required', 'write', 'ファイルをアップロード（file にヘッダーのないBase64文字列）', '!file !fileName contentType'],
  ['uploads_storage', 'GET', '/uploads/storage', 'required', 'read', '自分のストレージ使用状況とファイル一覧の取得', 'limit:integer offset:integer'],
  ['uploads_delete', 'DELETE', '/uploads', 'required', 'destructive', '指定した自分のファイルを削除', '!fileIds:array'],

  ['verification_status', 'GET', '/verification-applications/me', 'required', 'read', '自分の認証バッジ申請状態の取得'],
  ['verification_apply', 'POST', '/verification-applications', 'required', 'write', '認証バッジの新規申請'],
];

const uuid = '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';
const numeric = '[0-9]{1,16}';
const dmIdPattern = `(?:${uuid}|${numeric})`;
const hubId = '[A-Za-z0-9_-]{1,40}';
const patterns = {
  postId: numeric, noteId: numeric, userId: `(?:-1|${numeric})`, imposterId: numeric, memberId: numeric,
  scope: '(?:users|posts)', metric: '(?:followers|posts|likes|replies|impressions|aneus|aneus_rate)',
  dmId: dmIdPattern, messageId: '[A-Za-z0-9_-]{1,128}', instanceId: uuid, inviteId: uuid,
  requestId: uuid, groupId: uuid, spaceId: uuid, setId: hubId, themeId: hubId,
  docId: '[A-Za-z0-9_-]{1,100}', pollId: '[A-Za-z0-9_-]{1,128}',
  type: '(?:followers|posts|likes|stars)',
};

const fieldHelp = {
  message: 'Object with content or attachments, optional reply_to. Use a client-encrypted e2e envelope where required.',
  request_id: 'A UUID; reuse only for retries of this same DM.',
  client_nonce: 'Reuse the same nonce only when retrying this same post.',
  before: 'DM history cursor returned by the server.',
  member: 'Array of numeric user IDs.',
  file: 'Base64-encoded bytes without a data URL prefix.',
  from_user_ids: 'Comma-separated user IDs.',
  types: 'Comma-separated notification types.',
  scheduled_at: 'An ISO 8601 timestamp with timezone.',
  cursor: 'Use the cursor returned by the previous page unchanged.',
  liked: 'Only posts liked by the authenticated account. Requires mode: search.',
  bookmarked: 'Only posts bookmarked by the authenticated account. Requires mode: search.',
  order: 'In search mode: latest, oldest, or recommended.',
  tab: 'Timeline tab: foryou (default), following, friends, or announce. Global all/Recent is removed.',
  post_ids: 'Array of numeric post IDs.',
  present_ids: 'Up to 1,024 post IDs already in the feed; these will not be returned.',
  seen: 'Up to 256 viewed posts with numeric id and non-negative integer age_seconds.',
  target_kind: 'post, user, dm, dm_message, hub_emoji_set or hub_theme',
};

function fields(spec) {
  if (!spec) return [];
  return spec.split(' ').map(token => {
    const [name, type = 'string'] = token.replace(/^!/, '').split(':');
    return {
      name, type, required: token.startsWith('!'),
      ...(fieldHelp[name] && { description: fieldHelp[name] }),
      ...(['icon_data', 'header_image', 'iconData', 'headerImage'].includes(name) && { nullable: true }),
    };
  });
}

// Only discovery hints; dispatch must still pass through all the normal guards.
function scopeHints(method, path) {
  const [, resource, ...segments] = path.split('/');
  if (['translate', 'decorations', 'reports', 'ui'].includes(resource)) return [];
  if (resource === 'connect') return ['connect:use'];
  if (path === '/auth/me' || path === '/ranking/me' || path === '/ranking/daily/:scope/:metric') return ['profile:read', 'read:profile'];
  const samplePath = '/' + segments.map(s => s.startsWith(':') ? '1' : s).join('/');
  return requiredScopesFor(resource, method, samplePath);
}

function operation([id, method, path, registryAuth, access, summary, args]) {
  const params = Array.from(path.matchAll(/:(\w+)/g), match => match[1]);
  const paramPatterns = Object.fromEntries(params.map(name => [
    name, name === 'id' ? (path.startsWith('/calls/dm/') ? dmIdPattern : path.startsWith('/calls/') ? uuid : numeric) : patterns[name],
  ]));
  const scopes = scopeHints(method, path);
  const splitSection = id === 'users_likes' || id === 'users_stars';
  return {
    id, group: id.split('_')[0], method, path, summary, access,
    auth: scopes?.length === 0 ? 'bot' : registryAuth,
    registryAuth, scopes: scopes || [], params, paramPatterns,
    ...((id.startsWith('imposters_') || ['connect_remove_participant','ranking_daily'].includes(id)) && { appOnly: true }),
    query: method === 'GET' ? fields(args) : [],
    body: method === 'GET' ? [] : fields(args),
    ...(splitSection && { registryPath: '/users/:userId/:section(likes|stars)' }),
    ...(id === 'dm_get' && { fixedQuery: { mark_read: '0' } }),
    ...(id === 'posts_page' && { queryFlags: ['liked', 'bookmarked'] }),
    ...((id === 'stages_get' || id === 'calls_dm') && { omitResult: ['ice_servers'] }),
  };
}

const operations = definitions.map(operation);

module.exports = { operations, dmIdPattern };
