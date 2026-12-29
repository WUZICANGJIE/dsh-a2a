# DSH A2A

Connect DSH to A2A v1.0 text agents in either direction. Outbound access never implies permission to accept inbound tasks.

## Source and behavior

- Edit `src/client/` and `src/server/`, then run `npm run build` to regenerate `client.js` and `index.js`. Keep protocol parsing, task state and session policy separate.
- Agent Cards are public discovery data. A successful connection test is not authorization. Require a separate Bearer token for inbound RPC and HTTPS for non-loopback token transport.
- Keep inbound access off by default. Deny delegation and A2A callbacks in both modes. Safe mode limits tools, not file visibility. Full mode still respects host approvals. Fail closed if policy cannot be enforced.
- Serialize sends in one context, not across unrelated contexts. Distinguish timeout, cancellation, truncation and completion. Only report `retry_safe` when the request was not sent.
- Keep credentials isolated by profile. Rotate references on changes; only remove credentials the plugin owns. Never copy a peer’s identity or token into a test.

## Changes and documentation

- Target only the latest DSH Web release (currently 0.4). Use its public APIs. Remove old host shims, not saved settings, permission checks or recovery from service failures.
- Reproduce bugs first. For performance changes, compare the published and packed builds on the same workload. Prefer clear, maintainable code over smaller diffs or faster benchmarks. Skip optimizations that require new cache invalidation, private host APIs or extra lifecycle state.
- Use DSH controls and theme tokens. Update Chinese and English UI copy together wherever both are supported. Verify changed controls in a browser in light and dark themes, not just in DOM mocks.
- Keep [Chinese](README.md) and [English](docs/README.en.md) aligned and linked. Write for first use; keep license, attribution and data-sharing notices. Keep the English file under `docs/` to avoid npm auto-packing a second root README. Refresh `docs/images/overview.png` from the real UI with sample data after material visual changes.
- Use synthetic credentials and local fixtures. No real accounts, billed calls or telemetry by default. Only log sanitized failure categories, never content, IDs, raw errors or credentials.

## Verification

- Install with `npm ci --ignore-scripts`. Run `npm test` and `npm run check:release`. Put the intended DSH and pnpm on PATH and run `node test/host-smoke.mjs`.
- Test the packed `.tgz` on the latest running DSH Web in disposable profiles. Check fresh install, hot update from npm’s previous release, saved settings and a cold restart. Exercise the changed action, not just activation.
- Check authenticated and rejected inbound calls, both permission modes, cancellation, resume after restart and JSON/SSE completion against a loopback peer.

## Releases

- Preparing a runtime change for `main`? Bump `package.json` and `package-lock.json` together with `npm version patch --no-git-tag-version` for fixes, compatibility, tuning and small features. Do not follow DSH version numbers.
- Discuss larger features, major refactors or breaking changes before choosing a larger version bump. No separate release for documentation, tests alone or compatibility checks that change no runtime behavior.
- Never push, tag, publish or change a live installation without explicit approval. A stable `vX.Y.Z` tag on an approved `main` commit triggers npm Trusted Publishing.
- Follow [RELEASING.md](RELEASING.md) for validation and publishing. Verify `@wuzicangjie/dsh-a2a` at the exact version and `latest` against the approved tarball. Retry registry reads, not publication.
