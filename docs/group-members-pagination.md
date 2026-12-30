# Group member search and pagination

`GET /groups/:groupId/members` requires the same permissions as the original
member list: active membership for `status=active` (the default), and the
existing ban/moderation permission for `pending`, `invited`, or `banned`.
Private-group visibility is checked before any search.

| Parameter | Meaning |
|---|---|
| `status` | `active`, `pending`, `invited`, `banned` |
| `q` | Optional literal substring of the member's display name followed by their numeric user ID. Leading/trailing whitespace and letter case are ignored; symbols such as `%`, `_`, and `\\` are literal. Does not search handles, bios or other account fields. |
| `limit` | Number of members to return (1–200; default 200) |
| `offset` | Offset within the **matching** members (default 0) |

The response retains its `members` array and includes `has_more` (boolean)
and `next_offset` (integer or null). Pass `next_offset` unchanged on the
next request, with the same query, status and limit. Members are ordered by
join date ascending (undated members last), then numeric user ID ascending.
Empty searches list all members within the permitted membership status;
empty results return `members: []`, `has_more: false`, `next_offset: null`.

Example: `/groups/{groupId}/members?status=active&q=Alice&limit=50&offset=0`.
The server filters before pagination and performs full user serialization
only for the returned page. A D1 deployment must update its proxy worker
before using the new Node page API; an old worker's unfiltered legacy array
is not accepted as a successful search (HTTP 503).
