'use strict';

// 投票取得が票の全件取得ではなく集計で返ることと、
// 旧来の全票整形と出力が一致することの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function fixture() {
  const polls = [
    {
      id: 'p1', post_id: 11, user_id: 1, title: '好きな色',
      options: [{ id: 1, text: '赤' }, { id: 2, text: '青' }],
      allow_multiple: true, allow_other: true, show_results_before_voting: false,
      expires_at: null, closed: false, created_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'p2', post_id: 12, user_id: 2, title: '終わった投票',
      options: JSON.stringify([{ id: 1, text: 'はい' }, { id: 2, text: 'いいえ' }]),
      allow_multiple: false, allow_other: true, show_results_before_voting: true,
      expires_at: '2026-12-02T00:00:00.000Z', closed: true, created_at: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'p3', post_id: 13, user_id: 3, title: '票なし',
      options: [{ id: 1, text: 'A' }, { id: 2, text: 'B' }],
      allow_multiple: false, allow_other: false, show_results_before_voting: false,
      expires_at: null, closed: false, created_at: '2026-12-01T00:00:00.000Z',
    },
  ];
  const votes = [
    { poll_id: 'p1', user_id: 5, option_id: -1, other_text: '緑' },
    { poll_id: 'p1', user_id: 6, option_id: 1, other_text: null },
    { poll_id: 'p1', user_id: 7, option_id: -1, other_text: '' },
    { poll_id: 'p1', user_id: 7, option_id: 2, other_text: null },
    { poll_id: 'p1', user_id: 8, option_id: -1, other_text: '紫' },
    { poll_id: 'p1', user_id: 8, option_id: 1, other_text: null },
    { poll_id: 'p2', user_id: 5, option_id: 1, other_text: null },
    { poll_id: 'p2', user_id: 9, option_id: -1, other_text: 'どちらでも' },
  ];
  return { polls, votes };
}

function adapterWithFixture() {
  const { polls, votes } = fixture();
  const adapter = new PostgresAdapter({});
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      const text = String(sql);
      calls.push({ sql: text, params });
      if (text.includes('FROM polls')) {
        const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
        return { rows: polls.filter((p) => ids.includes(String(p.id))) };
      }
      if (text.includes('GROUP BY poll_id, option_id')) {
        const rows = [];
        for (const v of votes.filter((v) => params[0].includes(v.poll_id))) {
          const row = rows.find((r) => r.poll_id === v.poll_id && r.option_id === v.option_id);
          if (row) row.count += 1;
          else rows.push({ poll_id: v.poll_id, option_id: v.option_id, count: 1 });
        }
        return { rows };
      }
      if (text.includes('COUNT(DISTINCT user_id)')) {
        const rows = [];
        for (const id of params[0]) {
          const own = votes.filter((v) => v.poll_id === id);
          if (own.length) {
            rows.push({
              poll_id: id,
              total_votes: own.length,
              total_voters: new Set(own.map((v) => v.user_id)).size,
            });
          }
        }
        return { rows };
      }
      if (text.includes('other_text') && text.includes('ANY($3::text[])')) {
        const [ids, userId, otherIds] = params;
        return {
          rows: votes.filter((v) => ids.includes(v.poll_id)
            && ((otherIds.includes(v.poll_id) && v.option_id === -1 && v.other_text)
              || (userId != null && String(v.user_id) === String(userId)))),
        };
      }
      if (text.includes('other_text')) {
        return {
          rows: votes.filter((v) => params[0].includes(v.poll_id)
            && v.option_id === -1 && v.other_text),
        };
      }
      throw new Error(`想定外のクエリ: ${text}`);
    },
  };
  return { adapter, calls, polls, votes };
}

test('集計取得の出力が全票整形と一致する', async () => {
  const { adapter, polls, votes } = adapterWithFixture();
  for (const viewer of [null, 5, 7, 8, 99]) {
    const got = await adapter.getPollsByIds(['p1', 'p2', 'p3', 'missing'], viewer);
    assert.equal(got.size, 3);
    for (const poll of polls) {
      const expected = adapter._formatPoll(
        poll,
        votes.filter((v) => v.poll_id === poll.id),
        viewer,
      );
      assert.deepEqual(got.get(poll.id), expected, `viewer=${viewer} poll=${poll.id}`);
    }
    const single = await adapter.getPollById('p1', viewer);
    assert.deepEqual(single, got.get('p1'));
  }
});

test('票の全件取得クエリを発行しない', async () => {
  const { adapter, calls } = adapterWithFixture();
  await adapter.getPollsByIds(['p1', 'p2'], 7);
  await adapter.getPollById('p1', 7);
  for (const call of calls) {
    assert.ok(!call.sql.includes('SELECT * FROM poll_votes'), call.sql);
  }
  assert.ok(calls.some((c) => c.sql.includes('COUNT(DISTINCT user_id)')));
});

test('投票先の投稿IDは投票集計を取得せずに照会できる', async () => {
  const { adapter, calls } = adapterWithFixture();
  assert.equal((await adapter.getPollById('p1', 99)).post_id, '11');
  assert.equal(calls.length, 4);

  calls.length = 0;
  assert.equal(await adapter.getPollPostId('p1'), '11');
  assert.deepEqual(calls, [{ sql: 'SELECT post_id FROM polls WHERE id::text = $1', params: ['p1'] }]);
  assert.equal(await adapter.getPollPostId('missing'), null);
});
