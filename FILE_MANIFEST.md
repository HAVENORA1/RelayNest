# RelayNest — File Manifest

- **Package:** `RelayNest_Antigravity_Migration.zip`
- **Source project:** `/data/user/0/ai.antigem/files/home/projects/relaynest`
- **Generated:** 2026-12-09
- **Package state:** Phase 1 documentation only; **Phase 1 not approved**; no implementation code
- **File count:** 20
- **Integrity file:** `SHA256SUMS` (covers every packaged file except itself, including this manifest)
- **ZIP SHA-256:** in the sidecar `RelayNest_Antigravity_Migration.zip.sha256` and the delivery report

## Contents

| Path | Bytes | SHA-256 | Category | Purpose |
|---|---:|---|---|---|
| `.gitignore` | 343 | `b656c792fad5b3b74b03e458b16d49452a6a094d63d5f015e2f00e917302c2be` | Repository hygiene | Excludes secrets, dependencies, build output, logs, and local environment files |
| `README.md` | 4,281 | `c534e57d67db93c94d88bf8e224d4df6515211ccac8e14a3a2bc31db4de31938` | Project overview | Short project description, status, docs index, and handoff links |
| `PROGRESS.md` | 23,346 | `39f9d4253921b60b5769e3bf1fd12a58034d7b29459ef309fbbeb6c57b5d0a64` | Project status | Authoritative phase status, requirements, correction report, D1–D16, limitations, handoff |
| `HANDOFF.md` | 15,150 | `c6df24265dbf83f5c0b9ba496aac43bd1e9ce317b3a837d0a0fb4b2bd9115ad7` | Handoff | Immediate state, concise correction report, next actions, non-negotiable rules |
| `PROJECT_CONTEXT.md` | 20,303 | `3c01edaa2e3b882026e1a619a772c86a839f0d20d0591a9d968a70f9ce3e8845` | Handoff | Full context, architecture, invariants, capacity/monitoring reality, glossary |
| `MIGRATION_GUIDE.md` | 9,308 | `5246ebf81700b0b4abda273d4e7dc71bb6c8881d03c71bd329f125f97ed29d6e` | Handoff | Antigravity import, verification commands, troubleshooting, package rebuild steps |
| `NEXT_AGENT_PROMPT.md` | 6,191 | `110c93a7b65fa018b926295f516d3885c8c6d0809da1fdf4163c1aa54160f84c` | Handoff | Copy-paste first prompt for the next agent |
| `FILE_MANIFEST.md` | — (self) | — (self) | Integrity | This file: package inventory, sizes, hashes, exclusions |
| `SHA256SUMS` | 1,611 | — (verifies this manifest; excluded from itself) | Integrity | SHA-256 checksums for every packaged file except itself |
| `docs/00-master-spec.md` | 36,309 | `cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef` | Design | Owner master specification, verbatim and immutable |
| `docs/01-architecture.md` | 26,716 | `0bb64195bdd7fbf0e994182ff2d6efeda20c75aaa0072b0e87aead56028d0775` | Design | System, backend, Android, Worker architecture, flows, folder layout, dependencies |
| `docs/02-database.md` | 36,639 | `112c85c1dd7cf25685138fd8ad59a7e53c7e6ceb480aa71ec54fa37a17b93799` | Design | D1 schema, migrations plan, retention, atomic limiter, write budget, KV design |
| `docs/03-api-contract.md` | 32,421 | `a4720b2c842fba49c338caa30dd30c40ab0a5859d72e92cf0f862c1bc13fe632` | Design | Gateway/admin API contract, RelayNest key lifecycle, errors, limits, timeouts |
| `docs/04-adapters.md` | 15,404 | `4e5ff586a7f96e5c106575ebd5df2f51e292b19ce2e2484b208705fcf5bbc326` | Design | Adapter interface, provider mappings, capability model, streaming, error classification |
| `docs/05-security.md` | 18,868 | `f38d4e6b0bed91589fb2566af9a0fb3c9fe512929ba22364ac007624a85e612e` | Design | Threat model, auth, encryption, SSRF, redaction, rate limiting, rotation |
| `docs/06-routing.md` | 26,846 | `deef7090c37786b09894bcca41d0b813db2ff3a04386b002f9ddc0bdfd3015ff` | Design | Fallback groups, eligibility, strategies, cooldown, circuit breaker, timeout semantics |
| `docs/07-monitoring.md` | 18,686 | `ada5b7b1dc23cb4abbeecce32936c0c6d38a14b57d398bacd10032fe9cb2d657` | Design | Usage/quota truth model, hosting metrics, persistent vs in-memory local metrics, alerts |
| `docs/08-testing.md` | 20,599 | `30e766cc4e092cf67d741241a9694d55051d994bbd24e7579292f7fbbad97285` | Design | Test strategy and matrix, including limiter/accounting/write-budget/timeout tests |
| `docs/09-risks-decisions.md` | 18,401 | `6d708600026a3c16e4760651080d3363fb639cc964abd77271a24be847334c41` | Design | Risks, limitations, decisions D1–D16, phase-gate rule |
| `docs/10-roadmap.md` | 11,790 | `4c45d22be2ff241f5502178ae72a497540bc144580f9e9d064f24eaca4ae6949` | Design | Three-phase build plan, gates, and handoff protocol |

## Verification

```bash
# ZIP integrity and package checksum
unzip -t RelayNest_Antigravity_Migration.zip
sha256sum -c RelayNest_Antigravity_Migration.zip.sha256

# Per-file verification (run inside the extracted package root)
sha256sum -c SHA256SUMS

# Immutable owner spec
sha256sum docs/00-master-spec.md
# Expected: cd563628a2f70467258a357a45fc02c19390159953bb8a6558793975471ef1ef
```

`SHA256SUMS` includes `FILE_MANIFEST.md`; this manifest intentionally omits its own hash to avoid a self-reference. The `SHA256SUMS` row lists the predicted file size; its hash is omitted for the same reason. Every other file has a full hash.

## Excluded from the package

- `.git/` — local source-environment history is not packaged; the package is a clean tree.
- `RelayNest_Phase1_Documentation_Review.zip` and `RelayNest_Phase1_Documentation_Review/` — pre-correction review artifacts, stale duplicates.
- `node_modules/`, build output, caches, logs, temporary files.
- `.env`, `.dev.vars`, keys, passwords, tokens, provider credentials, keystores.
- Any `backend/` or `mobile/` implementation (none exists).

## Notes

- The package contains documentation only. There is no package manifest, migration, test suite, or build system.
- The schema SQL block in `docs/02-database.md` was applied cleanly to local SQLite (16 tables) as a syntax/schema check; this is not D1 verification.
- The master spec is byte-identical to the owner's original upload (SHA-256 above).
- No real secrets are included; key formats in the docs are placeholders.
