# Security, Taint & AGPL-3.0

> Narin enforces defense-in-depth across SQLite persistence, SSRF egress filtering, `tainted_context` quarantine, and `narin-ops` privilege separation.

## 1. Monotonic `tainted_context` Quarantine

- Reading external web pages (`web_fetch`), web search snippets (`web_search`), GitHub issues/PRs (`github_read_thread`), or application logs (`ops_logs`) latches `tasks.tainted_context = 1` and wraps payloads in `<untrusted_external_content>`.
- While tainted, all mutating tools with `allowedWhenTainted: false` (`ops_stage_deploy`, `ops_promote_prod`, `github_create_pr`, `github_merge_pr`) are blocked with `SecurityError`.
- `verify_release` validates evidence integrity only and **never** clears `tainted_context`.

## 2. Privilege Separation & Self-Unit Protection

- `narin.service` runs unprivileged without `sudo`. Only the 6 allowlisted subcommands (`status`, `logs`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`) pass over `/run/narin-ops/ops.sock`.
- Mutating operations targeting `narin*` or `narin-ops*` units are unconditionally vetoed.

## 3. GNU AGPL-3.0 Section 5(d) & Section 13

- Every `/api/*`, `/mcp`, and `/dashboard/*` response includes `Link: <<sourceUrl>>; rel="source"`.
- Full license text is served at [`/license`](/license) and machine-readable source offer metadata at [`/source`](/source).
