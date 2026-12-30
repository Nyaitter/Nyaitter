# Related posts

Use `GET /posts/:id/related?limit=20`. Pass the response's `next_cursor` unchanged to load the next page. The source post's keywords and specific topics determine what counts as related. Results still respect the viewer's access.

If the server returns HTTP 400 with `code: "INVALID_RELATED_CURSOR"`, discard the cached pagination chain and fetch the first page without a cursor. Do not convert the old cursor to an offset or send it again. If keeping rows already on screen, deduplicate by post ID before appending. Do not retry indefinitely if the new request also fails.
