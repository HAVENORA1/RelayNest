# RelayNest Phase 2.3 — Changelog

**Date:** 2026-12-10  
**Scope:** Source Code / Report Consistency Fix, Streaming Downstream Cancellation & Edge-Case Verification. No Phase 3 code written.

## Modified Files

| File | Summary of Change |
|---|---|
| `backend/src/utils/ssrf.ts` | Added `ip6-localhost` and `ip6-loopback` to `BLOCKED_HOSTNAMES` alongside trailing-dot normalization, octal/hex/shortened IPv4 rejection, single-label host rejection, and Workers DNS rebinding limitation docs. |
| `backend/src/services/execution.service.ts` | Wired downstream `output.writable` closure/cancellation (`outWriter.closed.catch` and `outWriter.write` catch) to cancel the upstream `reader` and record `client_disconnected`. |
| `PROGRESS.md` | Added Phase 2.3 verification & regression entry. |

## Added Files

| File | Purpose |
|---|---|
| `backend/tests/phase23-regression.test.ts` | 3 new regression tests: production spoofed `x-forwarded-for`/`x-real-ip` ignore, `ip6-localhost`/`ip6-loopback` SSRF blocks, downstream `stream.cancel()` upstream cancellation, no duplicate `[DONE]`, and mid-stream `controller.error()` closure without fallback. |
| `RELAYNEST_PHASE_2_3_FINAL_REPORT.md` | Phase 2.3 final consistency & verification report. |
| `RELAYNEST_PHASE_2_3_CHANGELOG.md` | Phase 2.3 changelog. |
| `RELAYNEST_PHASE_2_3_TEST_RESULTS.md` | Phase 2.3 test & clean-checkout execution results. |
