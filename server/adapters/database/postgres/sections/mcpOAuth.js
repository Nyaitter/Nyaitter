'use strict';

const { OAUTH_APP_PREFIX } = require('../../../../mcp/oauthContext');

const methods = {
  async createMcpOAuthClient(data) {
    return this._withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(716304221)');
      let { rows: count } = await client.query('SELECT count(*)::int AS count FROM mcp_oauth_clients');
      if (count[0].count >= 10000) {
        // 使用されない登録で枠が永久に埋まらないよう、承認・進行中の要求を持たない古い登録だけを整理する。
        await client.query(`DELETE FROM mcp_oauth_clients c WHERE c.created_at < NOW()-interval '1 day'
          AND NOT EXISTS (SELECT 1 FROM mcp_oauth_requests r WHERE r.client_id=c.client_id AND r.expires_at>NOW())
          AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id=c.client_id)`);
        ({ rows: count } = await client.query('SELECT count(*)::int AS count FROM mcp_oauth_clients'));
        if (count[0].count >= 10000) return null;
      }
      const { rows } = await client.query(`INSERT INTO mcp_oauth_clients(client_id,client_name,redirect_uris,auth_method,secret_hash)
        VALUES($1,$2,$3::jsonb,$4,$5) RETURNING *`, [data.clientId,data.name,JSON.stringify(data.redirectUris),data.authMethod,data.secretHash]);
      return rows[0];
    });
  },
  async getMcpOAuthClient(id) {
    return (await this.pool.query('SELECT * FROM mcp_oauth_clients WHERE client_id=$1',[id])).rows[0] || null;
  },
  async createMcpOAuthRequest(data) {
    return this._withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(716304222)');
      await client.query('DELETE FROM mcp_oauth_requests WHERE expires_at <= NOW()');
      const { rows } = await client.query('SELECT count(*)::int AS count FROM mcp_oauth_requests');
      if (rows[0].count >= 2000) return false;
      await client.query(`INSERT INTO mcp_oauth_requests(request_id,client_id,redirect_uri,resource,state,code_challenge,requested_scopes,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,[data.id,data.clientId,data.redirectUri,data.resource,data.state,data.challenge,JSON.stringify(data.scopes),data.expiresAt]);
      return true;
    });
  },
  async getMcpOAuthRequest(id) {
    return (await this.pool.query(`SELECT r.*,c.client_name FROM mcp_oauth_requests r JOIN mcp_oauth_clients c USING(client_id)
      WHERE r.request_id=$1 AND r.expires_at > NOW()`,[id])).rows[0] || null;
  },
  async denyMcpOAuthRequest(id) {
    return (await this.pool.query('DELETE FROM mcp_oauth_requests WHERE request_id=$1 AND expires_at>NOW() RETURNING *',[id])).rows[0] || null;
  },
  async approveMcpOAuthRequest({id,userId,appId,appHash,name,scopes,codeHash,codeExpiresAt}) {
    return this._withTransaction(async client => {
      const req=(await client.query('DELETE FROM mcp_oauth_requests WHERE request_id=$1 AND expires_at>NOW() RETURNING *',[id])).rows[0];
      if (!req) return {error:'invalid_request'};
      // Serialize the per-user authorized-app limit and grant installation.
      const user=(await client.query('SELECT id FROM users WHERE id=$1 AND id>0 FOR UPDATE',[userId])).rows[0];
      if(!user) return {error:'access_denied'};
      const existing=(await client.query('SELECT id FROM authorized_apps WHERE user_id=$1 AND app_id=$2 AND app_token_hash=$3 FOR UPDATE',[userId,appId,appHash])).rows[0];
      if(!existing) {
        const {rows}=await client.query('SELECT count(*)::int AS count FROM authorized_apps WHERE user_id=$1',[userId]);
        if(rows[0].count>=200) return {error:'app_limit'};
      }
      const app=await this.createAuthorizedApp(userId,appId,appHash,name,null,scopes,null,null,client);
      await client.query(`INSERT INTO mcp_oauth_grants(authorized_app_id,client_id,resource,redirect_uri,code_challenge,requested_scopes,granted_scopes,code_hash,code_expires_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9)
        ON CONFLICT(authorized_app_id) DO UPDATE SET client_id=EXCLUDED.client_id,resource=EXCLUDED.resource,redirect_uri=EXCLUDED.redirect_uri,
          code_challenge=EXCLUDED.code_challenge,requested_scopes=EXCLUDED.requested_scopes,granted_scopes=EXCLUDED.granted_scopes,
          code_hash=EXCLUDED.code_hash,code_expires_at=EXCLUDED.code_expires_at,access_hash=NULL,access_expires_at=NULL,refresh_hash=NULL,refresh_expires_at=NULL`,
      [app.id,req.client_id,req.resource,req.redirect_uri,req.code_challenge,JSON.stringify(req.requested_scopes),JSON.stringify(scopes),codeHash,codeExpiresAt]);
      return {request:req};
    });
  },
  async exchangeMcpOAuthGrant({kind,hash,clientId,resource,redirectUri,challenge,requestedScopes,accessHash,accessExpiresAt,refreshHash,refreshExpiresAt}) {
    if(!['code','refresh'].includes(kind)) throw new TypeError('Invalid grant kind');
    const {hashColumn,expiryColumn}=kind==='code'?{hashColumn:'code_hash',expiryColumn:'code_expires_at'}:{hashColumn:'refresh_hash',expiryColumn:'refresh_expires_at'};
    return this._withTransaction(async client => {
      const {rows}=await client.query(`SELECT g.*,a.scopes AS app_scopes,a.user_id FROM mcp_oauth_grants g JOIN authorized_apps a ON a.id=g.authorized_app_id
        WHERE g.${hashColumn}=$1 AND g.${expiryColumn}>NOW() AND g.client_id=$2 AND g.resource=$3 FOR UPDATE OF g,a`,[hash,clientId,resource]);
      const grant=rows[0];
      if(!grant|| (kind==='code'&&(grant.redirect_uri!==redirectUri||grant.code_challenge!==challenge)))return {error:'invalid_grant'};
      const scopes=grant.granted_scopes.filter(s=>grant.app_scopes.includes(s));
      if(!scopes.some(s=>s==='profile:read'||s.startsWith('read:')||s.includes(':')))return {error:'invalid_grant'};
      const resourceScopes=scopes.filter(s=>grant.requested_scopes.includes(s));
      if(requestedScopes && requestedScopes.some(s=>!resourceScopes.includes(s)))return {error:'invalid_scope'};
      const effective=requestedScopes ? scopes.filter(s=>requestedScopes.includes(s)||(!grant.requested_scopes.includes(s)&&['continuous_access','offline_access'].includes(s))) : scopes;
      const continuing=effective.includes('continuous_access')||effective.includes('offline_access');
      if(kind==='refresh'&&!scopes.some(s=>['continuous_access','offline_access'].includes(s)))return {error:'invalid_grant'};
      await client.query(`UPDATE mcp_oauth_grants SET code_hash=NULL,code_expires_at=NULL,access_hash=$2,access_expires_at=$3,
        refresh_hash=$4,refresh_expires_at=$5,granted_scopes=$6::jsonb WHERE authorized_app_id=$1`,
      [grant.authorized_app_id,accessHash,accessExpiresAt,continuing?refreshHash:null,continuing?refreshExpiresAt:null,JSON.stringify(effective)]);
      return {scopes:effective.filter(s=>grant.requested_scopes.includes(s)),continuing};
    });
  },
  async validateMcpOAuthAccessToken(hash,resource) {
    const {rows}=await this.pool.query(`SELECT g.granted_scopes,a.* FROM mcp_oauth_grants g JOIN authorized_apps a ON a.id=g.authorized_app_id
      WHERE g.access_hash=$1 AND g.resource=ANY($2::text[]) AND g.access_expires_at>NOW()`,[hash,Array.isArray(resource)?resource:[resource]]);
    const row=rows[0];
    if(!row || !row.app_id.startsWith(OAUTH_APP_PREFIX)) return null;
    const app=this._mapAuthorizedApp(row);
    return {...app,scopes:row.granted_scopes.filter(s=>app.scopes.includes(s))};
  },
  async updateMcpOAuthAppScopes(id,userId,scopes) {
    return this._withTransaction(async client => {
      const {rows}=await client.query('SELECT * FROM authorized_apps WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,userId]);
      const row=rows[0];
      if(!row||!row.app_id.startsWith(OAUTH_APP_PREFIX))return null;
      if(scopes.some(s=>!row.scopes.includes(s)))return {error:'consent_required'};
      const updated=(await client.query(`UPDATE authorized_apps SET scopes=$3::jsonb,access_token_id=NULL,access_token_hash=NULL,updated_at=NOW() WHERE id=$1 AND user_id=$2 RETURNING *`,[id,userId,JSON.stringify(scopes)])).rows[0];
      const continuing=scopes.includes('continuous_access')||scopes.includes('offline_access');
      if(!continuing)await client.query('UPDATE mcp_oauth_grants SET refresh_hash=NULL,refresh_expires_at=NULL WHERE authorized_app_id=$1',[id]);
      return this._mapAuthorizedApp(updated);
    });
  },
  async revokeMcpOAuthToken(hash,clientId,resource) {
    await this.pool.query(`DELETE FROM authorized_apps a USING mcp_oauth_grants g WHERE a.id=g.authorized_app_id
      AND g.client_id=$2 AND g.resource=ANY($3::text[]) AND (g.access_hash=$1 OR g.refresh_hash=$1)`,[hash,clientId,Array.isArray(resource)?resource:[resource]]);
  },
};
module.exports={methods};
