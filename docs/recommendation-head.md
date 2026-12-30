# Refresh recommended posts

Use `POST /posts/recommended/head` to add recommendations above an open feed. It accepts the same viewers and post visibility rules as the recommended timeline. An application token needs post **read** permission.

```json
{"limit":20,"present_ids":[83,41],"seen":[{"id":12,"age_seconds":900}]}
```

- `limit`: 1–100; default 30.
- `present_ids`: up to 1,024 IDs already in this feed. They will not be returned.
- `seen`: up to 256 posts that entered this viewer's viewport. A recent view lowers its rank temporarily, without hiding it. Entries at least 72 hours old have no effect. Keep this history separate for each account and server.

The response uses the same shape as `GET /posts/page?mode=recommended`. Prepend unique additions in response order; keep the current rows, scroll anchor and bottom-page position. An empty refresh is valid. Count only posts actually inserted, not the number of update signals or candidates.

Recommendations consider the topics you return to, including niche interests outside the standard genres. A focused match counts more than the same tag buried among unrelated ones. Refresh can bring another of your interests forward without removing posts already on screen.

Group recommendations rank posts from that group, not from the global feed. Suggested accounts are based on their public original posts: one strong match can outweigh several unrelated posts.
