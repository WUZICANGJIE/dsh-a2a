# Releases

When preparing a releasable fix, feature or performance change for `main`, update the versions in `package.json` and `package-lock.json` together with `npm version X.Y.Z --no-git-tag-version`. Repo-only changes outside the tarball do not require a release. Edit `src/` and run `npm run build` to regenerate both checked-in entry points. Update both locale files together. Never push, tag or publish without explicit approval.

Use Node 24 and Python 3.10+. From a clean checkout, run `npm ci --ignore-scripts`, `npm test`, and `npm run check:release`. The gate compares npm’s dry and real inventories, checks SRI, every member and byte, loader exports, version and lock. With the intended `dsh` and `pnpm` on PATH, run `node test/host-smoke.mjs` for each supported Web host. It installs the archive in a disposable profile, checks client combo, authenticated routes and both policies with a simulated model, then removes the profile.

Configure npm Trusted Publishing for `@wuzicangjie/dsh-a2a` → `WUZICANGJIE/dsh-a2a`, workflow `publish.yml`, no environment or npm token. Initial registration/bootstrap needs separate owner approval. Manual runs on `main` validate only. After approval push the matching stable `vX.Y.Z` tag on a reviewed commit reachable from `origin/main`.

Only the release job gets OIDC. It checks SHA-256 and size of the verified artifact and publishes that exact archive. Confirm the public version, `latest`, provenance and `dist.integrity`. Retry readback, not publication. Never reuse a published tag. Deployment is separate.
Credential check: `dsh-a2a.json` contains references, not plaintext bearer tokens. DSH's default local credentials service writes plaintext YAML with mode `0600`, not an encrypted keyring. For diskless tokens inject the profile-specific environment variable shown by the editor and leave the token field empty. Never migrate shared legacy keys across profiles.
