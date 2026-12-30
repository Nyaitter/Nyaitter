'use strict';

const pendingStatus = status => status === 'limited' || status === 'review';
const toISO = value => new Date(value).toISOString();
const rowCandidate = row => ({userId:Number(row.user_id), lastActiveAt:toISO(row.last_active_at),
  appropriate:Number(row.appropriate)||0, outcomes:Number(row.outcomes)||0});
const rowPending = row => ({userId:Number(row.user_id), noteId:Number(row.note_id), postId:Number(row.post_id)});

function installMemory(Adapter) {
  Adapter.prototype.listNoteRatingRequestCandidates = async function({activeSince,historySince,limit,excludedIds}) {
    const excluded=new Set(excludedIds.map(Number));
    const selected=[...this.users.values()].filter(u=>u.id>0&&!excluded.has(Number(u.id))&&!u.freeze&&!u.account_operation
        && Date.parse(u.last_active_at)>=Date.parse(activeSince))
      .sort((a,b)=>Date.parse(b.last_active_at)-Date.parse(a.last_active_at)||a.id-b.id).slice(0,limit);
    const rows=new Map(selected.map(u=>[Number(u.id),{userId:Number(u.id),lastActiveAt:toISO(u.last_active_at),appropriate:0,outcomes:0}]));
    for(const [key,noteId] of this.reviewerOutcomeClaims||[]) {
      const [userId,,day]=key.split(':'); const row=rows.get(Number(userId)),note=this.communityNotes.get(Number(noteId));
      if(!row||day<historySince||!note||!['public','rejected'].includes(note.status))continue;
      const event=this.reviewerOutcomeCandidates?.get(`${Number(noteId)}:${Number(userId)}`);
      if(!event)continue;
      row.outcomes++; if(Number(event.amount)>0)row.appropriate++;
    }
    return [...rows.values()];
  };
  Adapter.prototype.getNoteRequestEngagedIds=async function(postId,userIds) {
    const wanted=new Set(userIds);return (await this.listEngagedUsersByPost(postId)).filter(id=>wanted.has(Number(id)));
  };
  Adapter.prototype.listPendingNoteRatingRequests = async function(userIds,now) {
    const wanted=new Set(userIds.map(Number)),result=[];
    for(const row of this.noteRatingRequests.values()) {
      const note=this.communityNotes.get(row.noteId);
      if(wanted.has(row.userId)&&row.deliveredAt&&row.notificationId!=null&&this.notificationsById.has(row.notificationId)
        && Date.parse(row.expiresAt)>Date.parse(now)&&pendingStatus(note?.status)&&!this.noteRatings.has(`${row.noteId}:${row.userId}`))
        result.push({userId:row.userId,noteId:row.noteId,postId:note.postId});
    }
    return result;
  };
  Adapter.prototype.claimNoteRatingRequest = async function({noteId,userId,now,expiresAt,cooldownSince}) {
    const key=`${noteId}:${userId}`, note=this.communityNotes.get(noteId),post=note&&this.posts.get(Number(note.postId));
    const user=this.users.get(userId);
    if(!user||user.freeze||user.account_operation||!pendingStatus(note?.status)||!post||userId===Number(note.userId)||userId===Number(post.userId??post.user_id)
      ||this.noteRatings.has(key)||this.noteRatingRequests.has(key)
      ||[...this.noteRatingRequests.values()].some(row=>row.userId===userId&&Date.parse(row.requestedAt)>Date.parse(cooldownSince)))return false;
    this.noteRatingRequests.set(key,{noteId,userId,requestedAt:now,expiresAt,deliveredAt:null,notificationId:null});
    return true;
  };
  Adapter.prototype.finishNoteRatingRequest = async function({noteId,userId,notificationId,now}) {
    const row=this.noteRatingRequests.get(`${noteId}:${userId}`),notification=this.notificationsById.get(notificationId);
    if(!row||row.deliveredAt||!notification||Number(notification.userId)!==userId||notification.type!=='community_note'||Number(notification.postId??notification.target?.id)!==Number(this.communityNotes.get(noteId)?.postId))return false;
    row.deliveredAt=now;row.notificationId=notificationId;return true;
  };
  Adapter.prototype.releaseNoteRatingRequest = async function(noteId,userId) {
    const key=`${noteId}:${userId}`,row=this.noteRatingRequests.get(key);
    return Boolean(row&&!row.deliveredAt&&this.noteRatingRequests.delete(key));
  };
}

function installPostgres(Adapter) {
  Adapter.prototype.listNoteRatingRequestCandidates = async function({activeSince,historySince,limit,excludedIds}) {
    const {rows}=await this.pool.query(`WITH candidates AS MATERIALIZED (
      SELECT u.id,u.last_active_at FROM users u WHERE u.id>0 AND u.last_active_at>=$1
      AND NOT(u.id=ANY($4::int[])) AND COALESCE(u.freeze,'')='' AND u.account_operation IS NULL
      ORDER BY u.last_active_at DESC,u.id LIMIT $3
    )
    SELECT u.id AS user_id,u.last_active_at,COALESCE(h.appropriate,0) AS appropriate,COALESCE(h.outcomes,0) AS outcomes
    FROM candidates u LEFT JOIN LATERAL (
      SELECT COUNT(*) FILTER(WHERE r.amount>0) AS appropriate,COUNT(*) AS outcomes
      FROM reviewer_outcome_claims c JOIN reviewer_outcome_candidates r ON r.note_id=c.note_id AND r.user_id=c.user_id
      JOIN community_notes n ON n.id=c.note_id AND n.status IN ('public','rejected')
      WHERE c.user_id=u.id AND c.day >= $2
    ) h ON TRUE ORDER BY u.last_active_at DESC,u.id`,[activeSince,historySince,limit,excludedIds]);
    return rows.map(rowCandidate);
  };
  Adapter.prototype.getNoteRequestEngagedIds=async function(postId,userIds) {
    const {rows}=await this.pool.query(`SELECT user_id FROM likes WHERE post_id=$1 AND user_id=ANY($2::int[])
      UNION SELECT user_id FROM stars WHERE post_id=$1 AND user_id=ANY($2::int[])
      UNION SELECT user_id FROM reposts WHERE post_id=$1 AND user_id=ANY($2::int[])
      UNION SELECT user_id FROM posts WHERE reply_to=$1 AND user_id=ANY($2::int[])`,[postId,userIds]);
    return rows.map(r=>Number(r.user_id));
  };
  Adapter.prototype.listPendingNoteRatingRequests = async function(userIds,now) {
    if(!userIds.length)return [];
    const {rows}=await this.pool.query(`SELECT q.user_id,q.note_id,n.post_id FROM note_rating_requests q
      JOIN community_notes n ON n.id=q.note_id AND n.status IN ('limited','review')
      JOIN notifications notification ON notification.id=q.notification_id AND notification.user_id=q.user_id
      WHERE q.user_id=ANY($1::int[]) AND q.expires_at>$2 AND q.delivered_at IS NOT NULL AND q.notification_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM note_ratings r WHERE r.note_id=q.note_id AND r.user_id=q.user_id)`,[userIds,now]);
    return rows.map(rowPending);
  };
  Adapter.prototype.claimNoteRatingRequest = async function({noteId,userId,now,expiresAt,cooldownSince}) {
    return this._withTransaction(async client=>{
      // Serialize requests for the same recipient, not unrelated users.
      const locked=await client.query('SELECT u.id FROM users u WHERE u.id=$1 AND u.id>0 AND COALESCE(u.freeze,\'\')=\'\' AND account_operation IS NULL FOR UPDATE',[userId]);
      if(!locked.rowCount)return false;
      const result=await client.query(`INSERT INTO note_rating_requests(note_id,user_id,requested_at,expires_at)
        SELECT n.id,$2,$3,$4 FROM community_notes n JOIN posts p ON p.id=n.post_id
        WHERE n.id=$1 AND n.status IN ('limited','review') AND n.user_id<>$2 AND p.user_id<>$2
          AND NOT EXISTS (SELECT 1 FROM note_ratings r WHERE r.note_id=n.id AND r.user_id=$2)
          AND NOT EXISTS (SELECT 1 FROM note_rating_requests q WHERE q.user_id=$2 AND q.requested_at>$5)
        ON CONFLICT DO NOTHING`,[noteId,userId,now,expiresAt,cooldownSince]);
      return result.rowCount>0;
    });
  };
  Adapter.prototype.finishNoteRatingRequest = async function({noteId,userId,notificationId,now}) {
    return (await this.pool.query(`UPDATE note_rating_requests q SET delivered_at=$4,notification_id=$3
      WHERE q.note_id=$1 AND q.user_id=$2 AND q.delivered_at IS NULL AND EXISTS(SELECT 1 FROM notifications n WHERE n.id=$3 AND n.user_id=$2 AND n.type='community_note' AND n.post_id=(SELECT post_id FROM community_notes WHERE id=$1))`,[noteId,userId,notificationId,now])).rowCount>0;
  };
  Adapter.prototype.releaseNoteRatingRequest = async function(noteId,userId) {
    return (await this.pool.query('DELETE FROM note_rating_requests WHERE note_id=$1 AND user_id=$2 AND delivered_at IS NULL',[noteId,userId])).rowCount>0;
  };
}

function installD1(Adapter) {
  Adapter.prototype.listNoteRatingRequestCandidates = async function(options) {
    return this._read('/note-rating-requests/candidates',{body:options,cacheSeconds:0});
  };
  Adapter.prototype.getNoteRequestEngagedIds=async function(postId,userIds) {
    return this._read('/note-rating-requests/engaged',{body:{postId,userIds},cacheSeconds:0});
  };
  Adapter.prototype.listPendingNoteRatingRequests = async function(userIds,now) {
    return this._read('/note-rating-requests/pending',{body:{userIds,now},cacheSeconds:0});
  };
  Adapter.prototype.claimNoteRatingRequest = async function(options) {
    return this._write('/note-rating-requests/claim',options);
  };
  Adapter.prototype.finishNoteRatingRequest = async function(options) {
    return this._write('/note-rating-requests/finish',options);
  };
  Adapter.prototype.releaseNoteRatingRequest = async function(noteId,userId) {
    return this._write('/note-rating-requests/release',{noteId,userId});
  };
}

function validId(value) { return Number.isSafeInteger(value)&&value>0; }
function validDate(value) { return typeof value==='string'&&Number.isFinite(Date.parse(value)); }

async function handleD1(db,action,body) {
  if(action==='candidates') {
    const {activeSince,historySince,limit,excludedIds}=body;
    if(!validDate(activeSince)||!validDate(historySince)||!Number.isSafeInteger(limit)||limit<1||limit>500
      ||!Array.isArray(excludedIds)||excludedIds.length>10||!excludedIds.every(Number.isSafeInteger))return undefined;
    const {results}=await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT id,last_active_at FROM users WHERE id>0 AND last_active_at>=?
        AND id NOT IN(SELECT value FROM json_each(?)) AND COALESCE(freeze,'')='' AND account_operation IS NULL
      ORDER BY last_active_at DESC,id LIMIT ?
    ), history AS (
      SELECT c.user_id,SUM(CASE WHEN r.amount>0 THEN 1 ELSE 0 END) AS appropriate,COUNT(*) AS outcomes
      FROM reviewer_outcome_claims c JOIN candidates u ON u.id=c.user_id
        JOIN reviewer_outcome_candidates r ON r.note_id=c.note_id AND r.user_id=c.user_id
        JOIN community_notes n ON n.id=c.note_id AND n.status IN ('public','rejected')
      WHERE c.day>=? GROUP BY c.user_id
    ) SELECT u.id AS user_id,u.last_active_at,h.appropriate,h.outcomes FROM candidates u LEFT JOIN history h ON h.user_id=u.id
      ORDER BY u.last_active_at DESC,u.id`).bind(activeSince,JSON.stringify(excludedIds),limit,historySince).all();
    return results.map(rowCandidate);
  }
  if(action==='engaged') {
    const {postId,userIds}=body;
    if(!validId(postId)||!Array.isArray(userIds)||userIds.length>500||!userIds.every(validId))return undefined;
    const ids=JSON.stringify(userIds);
    const {results}=await db.prepare(`SELECT user_id FROM likes WHERE post_id=? AND user_id IN (SELECT value FROM json_each(?))
      UNION SELECT user_id FROM stars WHERE post_id=? AND user_id IN (SELECT value FROM json_each(?))
      UNION SELECT user_id FROM reposts WHERE post_id=? AND user_id IN (SELECT value FROM json_each(?))
      UNION SELECT user_id FROM posts WHERE reply_to=? AND user_id IN (SELECT value FROM json_each(?))`)
      .bind(postId,ids,postId,ids,postId,ids,postId,ids).all();
    return results.map(r=>Number(r.user_id));
  }
  if(action==='pending') {
    const {userIds,now}=body;
    if(!validDate(now)||!Array.isArray(userIds)||userIds.length>500||!userIds.every(validId))return undefined;
    if(!userIds.length)return [];
    const {results}=await db.prepare(`SELECT q.user_id,q.note_id,n.post_id FROM note_rating_requests q
      JOIN community_notes n ON n.id=q.note_id AND n.status IN ('limited','review')
      JOIN notifications notification ON notification.id=q.notification_id AND notification.user_id=q.user_id
      WHERE q.user_id IN (SELECT value FROM json_each(?)) AND q.expires_at>? AND q.delivered_at IS NOT NULL AND q.notification_id IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM note_ratings r WHERE r.note_id=q.note_id AND r.user_id=q.user_id)`).bind(JSON.stringify(userIds),now).all();
    return results.map(rowPending);
  }
  const {noteId,userId,now,expiresAt,cooldownSince,notificationId}=body;
  if(!validId(noteId)||!validId(userId))return undefined;
  if(action==='claim') {
    if(![now,expiresAt,cooldownSince].every(validDate))return undefined;
    const result=await db.prepare(`INSERT OR IGNORE INTO note_rating_requests(note_id,user_id,requested_at,expires_at)
      SELECT n.id,?,?,? FROM community_notes n JOIN posts p ON p.id=n.post_id
      WHERE n.id=? AND n.status IN ('limited','review') AND n.user_id<>? AND p.user_id<>?
      AND EXISTS(SELECT 1 FROM users u WHERE u.id=? AND COALESCE(u.freeze,'')='' AND u.account_operation IS NULL)
      AND NOT EXISTS(SELECT 1 FROM note_ratings r WHERE r.note_id=n.id AND r.user_id=?)
      AND NOT EXISTS(SELECT 1 FROM note_rating_requests q WHERE q.user_id=? AND q.requested_at>?)`)
      .bind(userId,now,expiresAt,noteId,userId,userId,userId,userId,userId,cooldownSince).run();
    return result.meta.changes>0;
  }
  if(action==='finish') {
    if(!validId(notificationId)||!validDate(now))return undefined;
    const result=await db.prepare(`UPDATE note_rating_requests SET delivered_at=?,notification_id=?
      WHERE note_id=? AND user_id=? AND delivered_at IS NULL
      AND EXISTS(SELECT 1 FROM notifications n WHERE n.id=? AND n.user_id=? AND n.type='community_note' AND n.post_id=(SELECT post_id FROM community_notes WHERE id=?))`)
      .bind(now,notificationId,noteId,userId,notificationId,userId,noteId).run();
    return result.meta.changes>0;
  }
  if(action==='release') {
    const result=await db.prepare('DELETE FROM note_rating_requests WHERE note_id=? AND user_id=? AND delivered_at IS NULL').bind(noteId,userId).run();
    return result.meta.changes>0;
  }
  return undefined;
}

module.exports={installMemory,installPostgres,installD1,handleD1};
