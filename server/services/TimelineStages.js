'use strict';

const { stageSettings } = require('./CallService');
const { getFollowRelationshipSnapshot } = require('../utils/postVisibility');
const { findBlockedTargetIds } = require('../utils/blockRelationship');

const pageSize = 50;
const maxStages = 20;

async function listTimelineStages(db, calls, viewerId) {
    const stages = [];
    for (let offset = 0; offset < 500 && stages.length < maxStages; offset += pageSize) {
        const spaces = await db.listSpaces({ liveFollowedBy: viewerId, limit: pageSize, offset });
        const snapshots = spaces.filter(space => space.visibility === 'public').map(space => ({
            space,
            settings: stageSettings(space),
            ownerId: Number(space.ownerId ?? space.owner_id),
            participants: [...(calls?.rooms.get(`stage:${space.id}`)?.keys() || [])],
        })).filter(({ settings, ownerId }) => settings?.status === 'live' && Number.isSafeInteger(ownerId) && ownerId > 0);
        const [blocked, { followingIds }] = await Promise.all([
            findBlockedTargetIds(db, viewerId, snapshots.flatMap(({ ownerId, participants }) => [ownerId, ...participants])),
            getFollowRelationshipSnapshot(db, viewerId, snapshots.map(({ ownerId }) => ownerId)),
        ]);
        for (const { space, settings, ownerId, participants } of snapshots) {
            const banned = new Set(Array.isArray(settings.banned_user_ids) ? settings.banned_user_ids.map(Number) : []);
            if (!followingIds.has(ownerId) || blocked.has(ownerId) || banned.has(Number(viewerId))) continue;
            stages.push({
                id: String(space.id),
                name: space.name,
                owner_id: ownerId,
                status: 'live',
                participant_count: participants.filter(id => !blocked.has(Number(id)) && !banned.has(Number(id))).length,
            });
            if (stages.length === maxStages) break;
        }
        if (spaces.length < pageSize) break;
    }
    return stages;
}

module.exports = { listTimelineStages };
