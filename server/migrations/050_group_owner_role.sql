-- グループのオーナーはロールではなく所有者として扱う。既存のオーナーロールを廃止し、割り当ては既定ロールへ移す。
UPDATE group_memberships gm
SET role_id = CASE
    WHEN gm.user_id = g.owner_id THEN (
        SELECT r.id FROM group_roles r
        WHERE r.group_id = g.id AND r.is_system AND r.name = 'admin'
        LIMIT 1
    )
    ELSE (
        SELECT r.id FROM group_roles r
        WHERE r.group_id = g.id AND r.is_system AND r.name = 'member'
        LIMIT 1
    )
END
FROM groups g
WHERE gm.group_id = g.id
  AND gm.role_id IN (SELECT id FROM group_roles WHERE is_system AND name = 'owner');

DELETE FROM group_roles WHERE is_system AND name = 'owner';
