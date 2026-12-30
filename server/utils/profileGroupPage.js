'use strict';

function profileGroupPageQuery(target, viewer, { groupId, hasPosts, limit, offset }, dialect = 'postgres') {
    const values = [];
    const bind = value => { values.push(value); return dialect === 'postgres' ? '$' + values.length : '?'; };
    const self = target === viewer;
    const filters = [`gm.user_id = ${bind(target)}`, "gm.status = 'active'", 'g.deleted_at IS NULL'];
    if (!self) filters.push(`EXISTS (SELECT 1 FROM group_memberships v WHERE v.group_id = g.id AND v.user_id = ${bind(viewer)} AND v.status = 'active')`);
    if (groupId != null) filters.push('g.id = ' + bind(groupId));
    const posts = (owner, group) => `EXISTS (SELECT 1 FROM posts p WHERE p.user_id = ${owner} AND p.group_id = ${group} AND p.reply_to IS NULL)`;
    if (hasPosts) filters.push(posts('gm.user_id','g.id'));
    const sort = (a) => (self ? a+'.joined_at DESC NULLS LAST, ' : '') + a+'.created_at DESC, '+a+'.id DESC';
    const text = `WITH matched AS (
        SELECT g.id, g.created_at, gm.joined_at, gm.user_id FROM group_memberships gm
        JOIN groups g ON g.id = gm.group_id WHERE ${filters.join(' AND ')}
    ), page AS (
        SELECT m.* FROM matched m ORDER BY ${sort('m')} LIMIT ${bind(limit)} OFFSET ${bind(offset)}
    )
    SELECT t.total, g.id, g.name, g.description, g.icon_data, g.header_image, g.visibility,
        (SELECT COUNT(*) FROM group_memberships c WHERE c.group_id = b.id AND c.status = 'active') AS member_count,
        ${hasPosts ? 'TRUE' : posts('b.user_id','b.id')} AS has_posts
    FROM (SELECT COUNT(*) AS total FROM matched) t LEFT JOIN page b ON TRUE
    LEFT JOIN groups g ON g.id = b.id ORDER BY ${sort('b')}`;
    return { text, values };
}
function profileGroupPageResult(rows) {
    return {
        total: Number(rows[0]?.total ?? 0),
        groups: rows.filter(row => row.id != null).map(({total, ...row}) => ({...row, member_count: Number(row.member_count), has_posts: Boolean(row.has_posts)})),
    };
}
module.exports = { profileGroupPageQuery, profileGroupPageResult };
