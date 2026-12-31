'use strict';

const tableKeys = {
    user_lists: (row) => row.id,
    user_list_members: (row) => `${row.list_id}:${row.user_id}`,
    user_list_subscriptions: (row) => `${row.list_id}:${row.user_id}`,
    bookmark_folders: (row) => row.id,
    bookmark_folder_assignments: (row) => `${row.user_id}:${row.post_id}`,
};

function idPage(rows, after, limit) {
    return rows.filter(({ id }) => id > after).sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit);
}

function postPage(rows, before, limit) {
    return rows.filter(({ post_id }) => before == null || post_id < before)
        .sort((a, b) => b.post_id - a.post_id).slice(0, limit);
}

class MemoryCollections {
    constructor(db) {
        this.db = db;
        this.tables = Object.fromEntries(Object.keys(tableKeys).map((table) => [table, new Map()]));
    }

    exportRows() {
        return Object.fromEntries(Object.entries(this.tables)
            .map(([table, rows]) => [table, Array.from(rows.values(), (row) => ({ ...row }))]));
    }

    importRows(tables) {
        for (const [table, key] of Object.entries(tableKeys)) {
            for (const row of tables[table] || []) this.tables[table].set(key(row), { ...row });
        }
    }

    deleteRows(table, matches) {
        const rows = this.tables[table];
        for (const [key, row] of rows) {
            if (matches(row)) rows.delete(key);
        }
    }

    deleteUser(userId) {
        for (const row of this.tables.user_lists.values()) this.deleteList(row.id, userId);
        for (const row of this.tables.bookmark_folders.values()) this.deleteFolder(row.id, userId);
        for (const table of ['user_list_members', 'user_list_subscriptions', 'bookmark_folder_assignments']) {
            this.deleteRows(table, (row) => row.user_id === userId);
        }
    }

    query(operation, ...values) {
        const operations = {
            createList: this.createList, updateList: this.updateList, deleteList: this.deleteList,
            getList: this.getList, ownerLists: this.ownerLists, subscriptions: this.subscriptions,
            addMember: this.addMember, removeMember: this.removeMember, members: this.members,
            matchMembers: this.matchMembers,
            subscribe: this.subscribe, unsubscribe: this.unsubscribe, listPosts: this.listPosts,
            createFolder: this.createFolder, updateFolder: this.updateFolder, deleteFolder: this.deleteFolder,
            getFolder: this.getFolder, folders: this.folders, moveBookmark: this.moveBookmark,
            clearBookmarkFolder: this.clearBookmarkFolder, folderPosts: this.folderPosts,
            unfiledPosts: this.unfiledPosts,
        };
        if (!Object.hasOwn(operations, operation)) throw new Error('Unknown collection operation');
        return operations[operation].call(this, ...values).map((row) => ({ ...row }));
    }

    createList(id, owner_id, name, is_private) {
        const row = { id, owner_id, name, is_private };
        this.tables.user_lists.set(id, row);
        return [row];
    }

    updateList(id, ownerId, name, privacy) {
        const row = this.tables.user_lists.get(id);
        if (row?.owner_id !== ownerId) return [];
        row.name = name ?? row.name;
        row.is_private = privacy ?? row.is_private;
        return [row];
    }

    deleteList(id, ownerId) {
        if (this.tables.user_lists.get(id)?.owner_id !== ownerId) return [];
        this.tables.user_lists.delete(id);
        this.deleteRows('user_list_members', (row) => row.list_id === id);
        this.deleteRows('user_list_subscriptions', (row) => row.list_id === id);
        return [{ id }];
    }

    visibleList(row, viewerId) {
        return row && (row.owner_id === viewerId || row.is_private === 0);
    }

    withSubscription(row, viewerId) {
        return { ...row, subscribed: Number(this.tables.user_list_subscriptions.has(`${row.id}:${viewerId}`)) };
    }

    getList(id, viewerId) {
        const row = this.tables.user_lists.get(id);
        return this.visibleList(row, viewerId) ? [this.withSubscription(row, viewerId)] : [];
    }

    ownerLists(ownerId, viewerId, after, limit) {
        const rows = [...this.tables.user_lists.values()]
            .filter((row) => row.owner_id === ownerId && this.visibleList(row, viewerId));
        return idPage(rows, after, limit).map((row) => this.withSubscription(row, viewerId));
    }

    subscriptions(after, viewerId, limit) {
        const rows = [...this.tables.user_list_subscriptions.values()]
            .filter((row) => row.user_id === viewerId).map((row) => this.tables.user_lists.get(row.list_id))
            .filter((row) => this.visibleList(row, viewerId));
        return idPage(rows, after, limit).map((row) => this.withSubscription(row, viewerId));
    }

    addMember(list_id, ownerId, user_id) {
        if (this.tables.user_lists.get(list_id)?.owner_id !== ownerId || !this.db.users.has(user_id)) return [];
        const key = `${list_id}:${user_id}`;
        if (this.tables.user_list_members.has(key)) return [];
        this.tables.user_list_members.set(key, { list_id, user_id });
        return [{ user_id }];
    }

    removeMember(listId, ownerId, userId) {
        if (this.tables.user_lists.get(listId)?.owner_id !== ownerId) return [];
        return this.tables.user_list_members.delete(`${listId}:${userId}`) ? [{ user_id: userId }] : [];
    }

    members(listId, viewerId, after, limit) {
        if (!this.visibleList(this.tables.user_lists.get(listId), viewerId)) return [];
        return [...this.tables.user_list_members.values()]
            .filter((row) => row.list_id === listId && row.user_id > after)
            .sort((a, b) => a.user_id - b.user_id).slice(0, limit).map(({ user_id }) => ({ user_id }));
    }

    matchMembers(listId, viewerId, encodedIds) {
        if (!this.visibleList(this.tables.user_lists.get(listId), viewerId)) return [];
        return [...new Set(JSON.parse(encodedIds))]
            .filter(user_id => this.tables.user_list_members.has(`${listId}:${user_id}`))
            .sort((a, b) => a - b).map(user_id => ({ user_id }));
    }

    subscribe(list_id, user_id) {
        if (!this.visibleList(this.tables.user_lists.get(list_id), user_id)) return [];
        const key = `${list_id}:${user_id}`;
        if (this.tables.user_list_subscriptions.has(key)) return [];
        this.tables.user_list_subscriptions.set(key, { list_id, user_id });
        return [{ user_id }];
    }

    unsubscribe(listId, userId) {
        return this.tables.user_list_subscriptions.delete(`${listId}:${userId}`) ? [{ user_id: userId }] : [];
    }

    listPosts(listId, viewerId, before, limit) {
        if (!this.visibleList(this.tables.user_lists.get(listId), viewerId)) return [];
        const members = this.tables.user_list_members;
        const rows = [];
        for (const post of this.db.posts.values()) {
            if (members.has(`${listId}:${post.userId}`)) rows.push({ post_id: post.id, user_id: post.userId });
        }
        return postPage(rows, before, limit);
    }

    createFolder(id, owner_id, name) {
        const row = { id, owner_id, name };
        this.tables.bookmark_folders.set(id, row);
        return [row];
    }

    updateFolder(id, ownerId, name) {
        const [row] = this.getFolder(id, ownerId);
        if (!row) return [];
        row.name = name;
        return [row];
    }

    deleteFolder(id, ownerId) {
        if (!this.getFolder(id, ownerId).length) return [];
        this.tables.bookmark_folders.delete(id);
        this.deleteRows('bookmark_folder_assignments', (row) => row.folder_id === id);
        return [{ id }];
    }

    getFolder(id, ownerId) {
        const row = this.tables.bookmark_folders.get(id);
        return row?.owner_id === ownerId ? [row] : [];
    }

    folders(ownerId, after, limit) {
        return idPage([...this.tables.bookmark_folders.values()].filter((row) => row.owner_id === ownerId), after, limit);
    }

    moveBookmark(user_id, post_id, folder_id) {
        const key = `${user_id}:${post_id}`;
        if (!this.db.stars.has(key) || !this.getFolder(folder_id, user_id).length) return [];
        this.tables.bookmark_folder_assignments.set(key, { user_id, post_id, folder_id });
        return [{ post_id }];
    }

    clearBookmarkFolder(userId, postId) {
        return this.tables.bookmark_folder_assignments.delete(`${userId}:${postId}`) ? [{ post_id: postId }] : [];
    }

    folderPosts(userId, folderId, before, limit) {
        if (!this.getFolder(folderId, userId).length) return [];
        return postPage([...this.tables.bookmark_folder_assignments.values()]
            .filter((row) => row.user_id === userId && row.folder_id === folderId)
            .map(({ post_id }) => ({ post_id })), before, limit);
    }

    unfiledPosts(userId, before, limit) {
        const rows = [...(this.db.starredPostIdsByUser.get(userId) || [])]
            .filter((id) => !this.tables.bookmark_folder_assignments.has(`${userId}:${id}`))
            .map((post_id) => ({ post_id }));
        return postPage(rows, before, limit);
    }
}

module.exports = MemoryCollections;
