# 08: Git skill install

**What to build:** `cosplay skill install <git-url> [--subpath <p>] [--rev <ref>]` fetches into a temp dir, resolves the ref to a full commit SHA, locates every skill in the repo (the repo is one skill package; `--subpath` installs a single skill), and publishes it through the same validation and registry path as ticket 06. Source, revision and the presence of scripts are shown first. Installation scripts are never run. skills.sh-style specifiers are out of scope until their resolution contract is verified.

**Blocked by:** 06

**Status:** done

- [x] Lockfile records source URL, subpath, full commit SHA and integrity digest
- [x] A repo with several skills installs all of them under the package ID by default; `--subpath` installs one; no prompt
- [x] A failed download or invalid repo leaves config untouched and only recoverable temp files
- [x] Integration test against a local fixture Git repo (no network in routine tests)

## Comments

- **2026-12-07:** Implemented and landed on `feat/issues-04-05-06` (`fc0df21`). Verified with `tsc --noEmit` (0 errors) and `bun test` (unit, integration, and cross-feature e2e suites passing).
