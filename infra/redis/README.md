# Redis Dual-Instance Key Placement (`INF-06`)

| Instance | Policy | Keys Owned | Eviction Safe? |
|---|---|---|---|
| `redis-cache` | `allkeys-lru` (no disk persistence) | `qry:result:*`, `qry:qr:*`, `qry:admit:*`, `qry:app:*`, `gw:jwks` | **Yes** — falls back to `parikshahub_query` DB on miss |
| `redis-state` | `noeviction` (`AOF everysec`) | `ctl:clock:snapshot`, `res:release_pointer:*`, `rl:*` (token buckets), `lease:*`, `ntf:budget:*`, `idemp:*` | **No** — eviction would break embargo, rate limits, or locks |
