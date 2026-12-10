# RelayNest — Antigravity Migration Guide

- **Package:** `RelayNest_Antigravity_Migration.zip`
- **Expected contents:** 20 files (11 design docs + 7 project/handoff docs + `SHA256SUMS` + `.gitignore`)
- **Source project:** `/data/user/0/ai.antigem/files/home/projects/relaynest`
- **Prepared:** 2026-12-09
- **Phase state:** Phase 1 **not approved**; no implementation code included or permitted yet.

This guide moves the existing project into Google Antigravity **without recreating it**. Do not scaffold a new backend or Flutter app, and do not regenerate the docs.

---

## 1. What the package contains

| Category | Files |
|---|---|
| Project overview | `README.md`, `PROGRESS.md` |
| Handoff | `HANDOFF.md`, `PROJECT_CONTEXT.md`, `MIGRATION_GUIDE.md`, `NEXT_AGENT_PROMPT.md`, `FILE_MANIFEST.md` |
| Design set | `docs/00-master-spec.md` through `docs/10-roadmap.md` |
| Repository hygiene | `.gitignore` |
| Integrity | `SHA256SUMS` |

`SHA256SUMS` covers every packaged file except itself. `FILE_MANIFEST.md` lists sizes, hashes, categories, and exclusions. The ZIP's own SHA-256 is in the sidecar `RelayNest_Antigravity_Migration.zip.sha256` and in the delivery report; it is intentionally not embedded inside the ZIP (that would be self-referential).

### Excluded on purpose

- `.git/` (local history remains in the source environment; the package is a clean tree)
- `RelayNest_Phase1_Documentation_Review.zip` and `RelayNest_Phase1_Documentation_Review/` (pre-correction review artifacts; stale duplicates)
- `node_modules/`, build output, caches, logs, temporary files
- `.env`, `.dev.vars`, keys, passwords, tokens, provider credentials, keystores
- Any `backend/` or `mobile/` implementation (none exists yet)

If you need the pre-correction review archive, retrieve it from the source environment; do not treat it as current design.

---

## 2. Verify before importing

Run these from the directory containing the ZIP. Windows users can use Git Bash/WSL or any SHA-256 tool.

```bash
# 1. Package checksum (sidecar contains: <hash>  RelayNest_Antigravity_Migration.zip)
sha256sum -c RelayNest_Antigravity_Migration.zip.sha256

# 2. Archive integrity
unzip -t RelayNest_Antigravity_Migration.zip

# 3. Extract into a new, empty directory (do not merge into an existing project)
mkdir -p relaynest-antigravity
cd relaynest-antigravity
unzip ../RelayNest_Antigravity_Migration.zip

# 4. Per-file checksums
sha256sum -c SHA256SUMS

# 5. Immutable master spec
sha256sum docs/00-master-spec.md
# Expected: cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef

# 6. Inventory
find . -type f | sort
```

Expected master-spec hash:

```
cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef
```

If any check fails: **stop**, re-download/copy the package, and do not edit files to “fix” hashes. Report the failure to the owner.

Optional secret scan (placeholders such as `rn_...` are expected; real keys are not):

```bash
grep -RInE '(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|rn_[A-Za-z0-9_-]{20,}|rna_[A-Za-z0-9_-]{20,})' . \
  --exclude=SHA256SUMS || echo "No long key-like strings found"
```

---

## 3. Import into Antigravity

1. Open Antigravity and choose **Open folder** / **Import project**.
2. Select the extracted `relaynest-antigravity` directory (the one containing `README.md`, `PROGRESS.md`, `docs/`, etc.).
3. **Do not** run a “new project” wizard, `npm create`, `wrangler init`, or `flutter create`. The project is documentation-only at this stage.
4. If Antigravity asks about a workspace type, choose a generic folder/workspace. There is no `package.json`, `pubspec.yaml`, or build system yet.
5. If Antigravity initializes a git repository, that is fine, but:
   - do not connect it to GitHub;
   - do not push;
   - do not add secrets;
   - do not commit the ZIP or review artifacts.
6. Open `HANDOFF.md` and follow its reading order.

There is nothing to install or build. Do not run backend or mobile commands.

---

## 4. First-run reading order

1. `HANDOFF.md` — immediate state, next actions, non-negotiable rules.
2. `PROGRESS.md` — authoritative status, owner requirements, correction report, D1–D16, limitations.
3. `PROJECT_CONTEXT.md` — architecture, invariants, capacity/monitoring reality.
4. `docs/00-master-spec.md` — owner spec (immutable).
5. `docs/09-risks-decisions.md` — risks, limitations, decisions, phase gate.
6. `MIGRATION_GUIDE.md` — this file (verification is already done if you reached here).
7. The design doc relevant to the next task.

Do not rely on the old review ZIP or on pre-correction text from memory.

---

## 5. Phase gate — read before doing anything

**Phase 1 is not approved.** The owner must explicitly say “Phase 1 approved” (or equivalent written approval). Until then:

- no backend/mobile source;
- no migrations, tests, CI, deployment, or GitHub resources;
- no Cloudflare account changes;
- no paid services;
- documentation edits only in response to owner review comments.

When approval arrives:

1. Record the exact phrase, date, and any decision changes in `PROGRESS.md`.
2. Start Phase 2 at `docs/10-roadmap.md` §2.1 (scaffold and baseline).
3. Verify the open platform/D1 items listed in `HANDOFF.md` §6 before claiming enforcement or capacity.
4. Keep `PROGRESS.md` current after every meaningful step.

If the owner requests design changes:

1. Edit the relevant Markdown docs only.
2. Record the change/date/reason in `PROGRESS.md`.
3. Re-run the consistency and secret checks.
4. Rebuild and re-verify the package (see §8).
5. Do not start implementation.

---

## 6. What the next agent should confirm back to the owner

After import and verification, report:

- package checksum and integrity result;
- master-spec checksum;
- file count and any missing/extra files;
- that no implementation code is present;
- that the current phase is still “Phase 1 — awaiting approval”;
- the four corrections + timeout clarification understood;
- the exact decision requested from the owner (approve D1–D16, or list changes);
- confirmation that no Phase 2 work will start without approval.

Do not claim the design is approved, tested, deployed, or capacity-verified.

---

## 7. Environment adaptation notes

- The source environment had Node/npm/pnpm/Java/git/curl, but **no Flutter/Dart** and only a partial Android SDK. Antigravity may differ; do not assume local APK builds.
- Phase 3 uses GitHub Actions for the APK because of this.
- SQLite was used only to syntax-check the schema SQL block. It is not Cloudflare D1; D1 behavior must be verified in Phase 2.
- `gh` was not logged in and no GitHub account existed. Do not assume HAVENORA1 belongs to the owner.
- Paths in the package are relative; no source-machine absolute paths are required to open it.

---

## 8. Rebuilding the package after approved doc changes

Only when the owner requests documentation changes (not implementation):

```bash
# From the project root, with all intended docs finalized:
# 1. Re-run spec and secret checks.
sha256sum docs/00-master-spec.md
grep -RInE '(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|rn_[A-Za-z0-9_-]{20,}|rna_[A-Za-z0-9_-]{20,})' . \
  --exclude='*.zip' --exclude=SHA256SUMS || true

# 2. Regenerate FILE_MANIFEST.md and SHA256SUMS for the intended file list.
#    (Follow the current manifest format; keep FILE_MANIFEST self-hash omitted.)

# 3. Stage only the intended files, then create a fresh ZIP.
#    Do not include .git, review artifacts, caches, or secrets.

# 4. Verify exactly as in §2 and update the sidecar checksum.
sha256sum RelayNest_Antigravity_Migration.zip > RelayNest_Antigravity_Migration.zip.sha256
```

The original spec must remain byte-identical. Never “fix” it.

---

## 9. Troubleshooting

| Symptom | Action |
|---|---|
| `sha256sum -c` fails on the ZIP | Re-copy the ZIP; verify the sidecar belongs to this build. Do not extract/edit. |
| `unzip -t` reports errors | Package is corrupt; rebuild from the source project or re-download. |
| `SHA256SUMS` fails on one file | Stop. Compare with `FILE_MANIFEST.md`; re-extract from a fresh ZIP. Do not patch hashes. |
| Master-spec hash differs | Stop immediately; the immutable spec was altered. Restore from the original upload or a trusted copy. |
| Antigravity tries to scaffold | Cancel; open the folder as an existing project. There is intentionally no package manifest. |
| Missing `docs/` file | Re-extract; if still missing, report which file and hash. |
| Line endings look different | The package preserves the source LF files; editors may display CRLF. Hashes are authoritative. |
| Git repo absent | Expected: `.git` is excluded. Initialize a new repo only if desired; do not push or add secrets. |

---

## 10. Acceptance checklist

- [ ] ZIP SHA-256 matches the sidecar.
- [ ] `unzip -t` passes.
- [ ] All 20 files extracted; no unexpected files.
- [ ] `sha256sum -c SHA256SUMS` passes.
- [ ] Master-spec SHA-256 matches `cd5636...1ef1ef`.
- [ ] No implementation code, package manifests, migrations, tests, or secrets present.
- [ ] `PROGRESS.md` still says Phase 1 awaiting approval.
- [ ] `HANDOFF.md` reading order followed.
- [ ] No Phase 2 work started.
- [ ] Owner asked for explicit approval of D1–D16.
