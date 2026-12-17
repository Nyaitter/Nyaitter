'use strict';

// シグナルだけを配る。メッセージ本文・鍵・接続・過去のイベントは保持しない。
// WebSocket と分離し、待機でユーザーをオンラインにしたり Push を抑止したりしない。
const MAX_WAITERS = 512;
const MAX_PER_USER = 4;

class InboxWakeups {
  #byUser = new Map();
  #count = 0;

  subscribe(userId, kind, dmId) {
    const id = Number(userId);
    const entries = this.#byUser.get(id) || new Set();
    if (this.#count >= MAX_WAITERS || entries.size >= MAX_PER_USER) return null;
    let pending = Promise.withResolvers();
    const slot = {
      kind, dmId,
      wake: () => pending.resolve(true),
      close: () => {
        if (!entries.delete(slot)) return;
        this.#count--;
        if (!entries.size) this.#byUser.delete(id);
        pending.resolve(false);
      },
    };
    entries.add(slot);
    this.#byUser.set(id, entries);
    this.#count++;
    return {
      next: async () => {
        const signaled = await pending.promise;
        if (!entries.has(slot)) return false;
        pending = Promise.withResolvers();
        return signaled;
      },
      close: slot.close,
    };
  }

  notify(userId, kind, dmId) {
    const entries = this.#byUser.get(Number(userId));
    if (!entries) return;
    for (const slot of entries) {
      if (slot.kind === kind && slot.dmId === dmId) slot.wake();
    }
  }

  closeAll() {
    for (const entries of this.#byUser.values()) {
      for (const slot of entries) slot.close();
    }
  }
}

module.exports = InboxWakeups;
