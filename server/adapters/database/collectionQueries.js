'use strict';

const visibleList = '(l.owner_id = $2 OR l.is_private = 0)';
const listFields = `l.*, CASE WHEN EXISTS (
    SELECT 1 FROM user_list_subscriptions s WHERE s.list_id = l.id AND s.user_id = $2
) THEN 1 ELSE 0 END AS subscribed`;

const queries = {
    createList: `INSERT INTO user_lists (id, owner_id, name, is_private)
        VALUES ($1, $2, $3, $4) RETURNING *`,
    updateList: `UPDATE user_lists SET name = COALESCE($3, name), is_private = COALESCE($4, is_private)
        WHERE id = $1 AND owner_id = $2 RETURNING *`,
    deleteList: 'DELETE FROM user_lists WHERE id = $1 AND owner_id = $2 RETURNING id',
    getList: `SELECT ${listFields} FROM user_lists l WHERE l.id = $1 AND ${visibleList}`,
    ownerLists: `SELECT ${listFields} FROM user_lists l
        WHERE l.owner_id = $1 AND ${visibleList} AND l.id > $3 ORDER BY l.id LIMIT $4`,
    subscriptions: `SELECT ${listFields} FROM user_list_subscriptions s
        JOIN user_lists l ON l.id = s.list_id
        WHERE s.user_id = $2 AND ${visibleList} AND s.list_id > $1 ORDER BY s.list_id LIMIT $3`,
    addMember: `INSERT INTO user_list_members (list_id, user_id)
        SELECT l.id, u.id FROM user_lists l CROSS JOIN users u
        WHERE l.id = $1 AND l.owner_id = $2 AND u.id = $3
        ON CONFLICT (list_id, user_id) DO NOTHING RETURNING user_id`,
    removeMember: `DELETE FROM user_list_members WHERE list_id = $1 AND user_id = $3
        AND EXISTS (SELECT 1 FROM user_lists WHERE id = $1 AND owner_id = $2) RETURNING user_id`,
    members: `SELECT m.user_id FROM user_list_members m JOIN user_lists l ON l.id = m.list_id
        WHERE m.list_id = $1 AND ${visibleList} AND m.user_id > $3 ORDER BY m.user_id LIMIT $4`,
    subscribe: `INSERT INTO user_list_subscriptions (list_id, user_id)
        SELECT l.id, $2 FROM user_lists l WHERE l.id = $1 AND ${visibleList}
        ON CONFLICT (list_id, user_id) DO NOTHING RETURNING user_id`,
    unsubscribe: 'DELETE FROM user_list_subscriptions WHERE list_id = $1 AND user_id = $2 RETURNING user_id',
    // 公開範囲とメンバーの有無を先に確定し、対象がないときは投稿を走査しない。
    listPosts: `SELECT p.id AS post_id, p.user_id FROM user_list_members m
        JOIN posts p ON p.user_id = m.user_id
        WHERE m.list_id = $1
        AND EXISTS (
            SELECT 1 FROM user_lists l WHERE l.id = $1 AND ${visibleList}
              AND EXISTS (SELECT 1 FROM user_list_members member WHERE member.list_id = l.id)
        )
        AND (CAST($3 AS INTEGER) IS NULL OR p.id < $3)
        ORDER BY p.id DESC LIMIT $4`,
    createFolder: `INSERT INTO bookmark_folders (id, owner_id, name) VALUES ($1, $2, $3) RETURNING *`,
    updateFolder: 'UPDATE bookmark_folders SET name = $3 WHERE id = $1 AND owner_id = $2 RETURNING *',
    deleteFolder: 'DELETE FROM bookmark_folders WHERE id = $1 AND owner_id = $2 RETURNING id',
    getFolder: 'SELECT * FROM bookmark_folders WHERE id = $1 AND owner_id = $2',
    folders: 'SELECT * FROM bookmark_folders WHERE owner_id = $1 AND id > $2 ORDER BY id LIMIT $3',
    moveBookmark: `INSERT INTO bookmark_folder_assignments (user_id, post_id, folder_id)
        SELECT s.user_id, s.post_id, f.id FROM stars s JOIN bookmark_folders f ON f.owner_id = s.user_id
        WHERE s.user_id = $1 AND s.post_id = $2 AND f.id = $3
        ON CONFLICT (user_id, post_id) DO UPDATE SET folder_id = excluded.folder_id RETURNING post_id`,
    clearBookmarkFolder: `DELETE FROM bookmark_folder_assignments
        WHERE user_id = $1 AND post_id = $2 RETURNING post_id`,
    folderPosts: `SELECT a.post_id FROM bookmark_folder_assignments a
        JOIN bookmark_folders f ON f.id = a.folder_id AND f.owner_id = a.user_id
        WHERE a.user_id = $1 AND a.folder_id = $2 AND (CAST($3 AS INTEGER) IS NULL OR a.post_id < $3)
        ORDER BY a.post_id DESC LIMIT $4`,
    unfiledPosts: `SELECT s.post_id FROM stars s WHERE s.user_id = $1
        AND (CAST($2 AS INTEGER) IS NULL OR s.post_id < $2)
        AND NOT EXISTS (SELECT 1 FROM bookmark_folder_assignments a
            WHERE a.user_id = s.user_id AND a.post_id = s.post_id)
        ORDER BY s.post_id DESC LIMIT $3`,
};

function collectionQuery(operation, dialect = 'postgres') {
    if (operation === 'matchMembers') {
        const membership = dialect === 'sqlite'
            ? 'm.user_id IN (SELECT CAST(value AS INTEGER) FROM json_each($3))'
            : 'm.user_id = ANY(ARRAY(SELECT CAST(value AS INTEGER) FROM jsonb_array_elements_text(CAST($3 AS jsonb))))';
        return `SELECT m.user_id FROM user_list_members m JOIN user_lists l ON l.id = m.list_id
            WHERE m.list_id = $1 AND ${visibleList}
            AND ${membership}
            ORDER BY m.user_id`;
    }
    if (!Object.hasOwn(queries, operation)) throw new Error('Unknown collection operation');
    return queries[operation];
}

module.exports = { collectionQuery };
