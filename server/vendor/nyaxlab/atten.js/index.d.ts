export interface PageInfo {
  limit: number;
  order: string;
  cursor: string | null;
  next: string | null;
  refreshCursor: unknown;
  back: string | null;
  hasMore: boolean;
  cursorRefreshed: boolean;
}

export interface ListResult<T = any> {
  items: T;
  page?: PageInfo;
}

export interface PageOptions {
  cursor?: string | number;
  limit?: number;
  order?: 'asc' | 'desc';
}

export interface AttenClientOptions {
  accessToken: string;
  refreshToken?: string;
  apiBaseUrl?: string;
  webOrigin?: string;
  scratchName?: string;
  actingUserId?: string | number;
  clientId?: string;
  timeoutMs?: number;
  userAgent?: string;
  fetch?: typeof fetch;
}

export class AttenApiError extends Error {
  status: number;
  statusText: string;
  body: unknown;
  code: string;
  details: Record<string, unknown>;
  meta: Record<string, unknown>;
  readonly isNotFound: boolean;
  readonly isUnauthorized: boolean;
  readonly isForbidden: boolean;
  readonly isAuthRequired: boolean;
}

export class AttenRealtime {
  constructor(options: { url: string; cookie?: string; webSocketFactory?: (url: string, options: unknown) => unknown });
  on(event: string, listener: (data: any) => void): () => void;
  onStatus(listener: (status: string) => void): () => void;
  getStatus(): string;
  connect(): void;
  disconnect(): void;
}

export const REALTIME_EVENTS: string[];

export class AttenClient {
  constructor(options: AttenClientOptions);
  accessToken: string;
  refreshToken: string | null;
  actingUserId: string | null;

  request(path: string, options?: Record<string, unknown>): Promise<any>;
  requestWithMeta(path: string, options?: Record<string, unknown>): Promise<{ data: any; meta: any; page?: PageInfo }>;
  refreshSession(): Promise<boolean>;
  connectRealtime(options?: { webSocketFactory?: (url: string, options: unknown) => unknown }): AttenRealtime;

  // セッション
  getSession(): Promise<any>;
  deleteSession(): Promise<any>;
  getSessionUsers(): Promise<any>;
  addSessionUser(payload: unknown): Promise<any>;
  removeSessionUser(username: string): Promise<any>;
  updateSessionUser(userId: string | number, options?: { pushEnabled?: boolean }): Promise<any>;
  setActor(userId: string | number): Promise<any>;
  clearActor(): Promise<any>;
  sudoActor(token: string): Promise<any>;
  getPushSubscription(): Promise<any>;
  subscribePush(subscription: { endpoint: string; p256dh: string; auth: string }): Promise<any>;
  unsubscribePush(): Promise<any>;
  getPushPublicKey(): Promise<any>;

  // ユーザー
  getUser(username: string): Promise<any>;
  updateUser(username: string, fields?: Record<string, unknown>): Promise<any>;
  getUserSettings(username: string): Promise<any>;
  updateUserSettings(username: string, fields?: Record<string, unknown>): Promise<any>;
  getUserPosts(username: string, options?: PageOptions & { sort?: string }): Promise<ListResult>;
  getUserLoves(username: string, options?: PageOptions): Promise<ListResult>;
  getUserMedias(username: string, options?: PageOptions): Promise<ListResult>;
  getUserBookmarks(username: string, options?: PageOptions): Promise<ListResult>;
  getUserFollowers(username: string, options?: PageOptions): Promise<ListResult>;
  getUserFollowing(username: string, options?: PageOptions): Promise<ListResult>;
  followUser(username: string): Promise<any>;
  unfollowUser(username: string): Promise<any>;
  muteUser(username: string): Promise<any>;
  unmuteUser(username: string): Promise<any>;
  listMyMutes(options?: PageOptions): Promise<ListResult>;
  getUserBan(username: string): Promise<any>;
  reportUser(username: string, options?: { kind?: string; turnstileResponse?: string }): Promise<any>;
  requestPostAccess(username: string): Promise<any>;
  cancelPostAccess(username: string): Promise<any>;
  listPostAccessRequests(username: string, options?: PageOptions): Promise<ListResult>;
  listProfileViewers(username: string, options?: PageOptions): Promise<ListResult>;
  acceptProfileViewer(username: string, viewerUsername: string): Promise<any>;
  declineProfileViewer(username: string, viewerUsername: string): Promise<any>;
  removeProfileViewer(username: string, viewerUsername: string): Promise<any>;
  createUser(payload: unknown): Promise<any>;

  // チャット / DM
  listChats(options?: PageOptions): Promise<ListResult>;
  getChat(channelId: string | number): Promise<any>;
  createGroupChat(title: string): Promise<any>;
  updateChat(channelId: string | number, fields?: Record<string, unknown>): Promise<any>;
  deleteChat(channelId: string | number): Promise<any>;
  listChatMembers(channelId: string | number, options?: PageOptions): Promise<ListResult>;
  addChatMember(channelId: string | number, username: string): Promise<any>;
  removeChatMember(channelId: string | number, username: string): Promise<any>;
  joinChat(channelId: string | number): Promise<any>;
  leaveChat(channelId: string | number): Promise<any>;
  transferChatOwner(channelId: string | number, targetUserId: string | number): Promise<any>;
  getUnreadChatCount(): Promise<any>;
  markChatRead(channelId: string | number): Promise<any>;
  getDirectChat(username: string): Promise<any>;
  createDirectChat(username: string): Promise<any>;
  getOrCreateDirectChat(username: string): Promise<any>;
  listMessages(channelId: string | number, options?: PageOptions): Promise<ListResult>;
  getMessage(messageId: string | number): Promise<any>;
  sendMessage(channelId: string | number, content: string, options?: { attachmentIds?: unknown[]; replyId?: unknown }): Promise<any>;
  deleteMessage(messageId: string | number): Promise<any>;
  sendDirectMessage(username: string, content: string, options?: { attachmentIds?: unknown[]; replyId?: unknown }): Promise<any>;

  // 投稿
  getPost(postId: string | number): Promise<any>;
  createPost(content: string, options?: Record<string, unknown>): Promise<any>;
  replyToPost(postId: string | number, content: string, options?: Record<string, unknown>): Promise<any>;
  editPost(postId: string | number, content: string): Promise<any>;
  deletePost(postId: string | number): Promise<any>;
  getPostReplies(postId: string | number, options?: PageOptions): Promise<ListResult>;
  getPostQuotes(postId: string | number, options?: PageOptions): Promise<ListResult>;
  getPostReposts(postId: string | number, options?: PageOptions): Promise<ListResult>;
  getPostLoves(postId: string | number, options?: PageOptions): Promise<ListResult>;
  getPostParents(postId: string | number): Promise<any>;
  getPostHistory(postId: string | number): Promise<any>;
  lovePost(postId: string | number): Promise<any>;
  unlovePost(postId: string | number): Promise<any>;
  repostPost(postId: string | number): Promise<any>;
  unrepostPost(postId: string | number): Promise<any>;
  bookmarkPost(postId: string | number): Promise<any>;
  unbookmarkPost(postId: string | number): Promise<any>;
  votePoll(postId: string | number, optionId: unknown): Promise<any>;
  reportPost(postId: string | number, options?: { kind?: string; turnstileResponse?: string }): Promise<any>;

  // 通知
  listNotices(options?: PageOptions): Promise<ListResult>;
  getUnreadNoticeCount(): Promise<any>;
  markNoticesReadUpTo(noticeId: unknown): Promise<any>;

  // 探索 / 検索
  getExploreMix(options?: { limit?: number }): Promise<any>;
  getExploreRecent(options?: PageOptions): Promise<ListResult>;
  getExploreFollowing(options?: PageOptions): Promise<ListResult>;
  getExploreThemes(options?: PageOptions): Promise<ListResult>;
  getExploreTrend(): Promise<any>;
  search(options?: Record<string, unknown>, pageOptions?: PageOptions): Promise<ListResult>;

  // 添付
  uploadAttachment(body: unknown, options?: { category?: string }): Promise<any>;
  listAttachments(options?: PageOptions): Promise<ListResult>;
  deleteAttachment(attachmentId: string | number): Promise<any>;

  // アカウント
  getStats(): Promise<any>;
  listWarns(options?: PageOptions): Promise<ListResult>;
  listPasskeys(): Promise<any[]>;
  createPasskeyOptions(token: string): Promise<any>;
  createPasskey(args: { credential: unknown; name?: string; token: string }): Promise<any>;
  renamePasskey(passkeyId: string | number, name: string): Promise<any>;
  deletePasskey(passkeyId: string | number): Promise<any>;
  getBot(username: string): Promise<any>;
  createBot(username: string, options?: { name?: string; token: string }): Promise<any>;
  deleteBot(username: string): Promise<any>;
  listUserSessions(username: string, options?: PageOptions): Promise<ListResult>;
  deleteUserSessions(username: string): Promise<any>;
  deleteUserSession(username: string, sessionId: string | number): Promise<any>;
  requestAccountDeletion(token?: string): Promise<any>;
  cancelAccountDeletion(): Promise<any>;
  issueScratchVerification(payload: unknown): Promise<any>;
  verifyScratch(payload: unknown): Promise<any>;
  createVerifyPasskeyOptions(payload: unknown): Promise<any>;
  verifyPasskey(payload: unknown): Promise<any>;
}
