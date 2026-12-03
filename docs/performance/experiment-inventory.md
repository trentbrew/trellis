# Performance experiment inventory

Record promote / hold / revert decisions for measured changes.

| Date | Experiment | Control | Candidate | Result | Decision |
| ---- | ---------- | ------- | --------- | ------ | -------- |
| 2026-09-24 | Profile-context injection (`TRELLIS_PROFILE_CONTEXT_ARM`) | `off` | `session` | L1: session rubric 100% vs off 53.3% (`experiments/profile-context/check.ts` PROMOTE). L2 live cohort pending. | **HOLD default `off`** until 14d L2 report; opt-in `session` for cohort |
| 2026-12-03 | Hub snapshot retention + SQLite cache bounds + singleton EAV index buckets (`d840d47`, ADR 0067) | append-every-snapshot, `Set<number>` buckets, default SQLite cache | keep 2 snapshots, `IndexBucket` (`number \| Set<number>`), `cache_size=-16 MB`, `mmap_size=0` | **Live observation, not a `bench/run.ts` experiment — no `bench/results` row.** Live hub `default.sqlite` 2.26 GB → 477 MB; startup cgroup peak 2.6 GB → 1.72 GB; early steady state 181 MB → 75 MB; entity parity 13,126/13,126 (0 missing) against a pre-rollout backup. | **PROMOTE** (default on) for the Bun `bun:sqlite` path; Node `BetterSqliteKernelBackend` unchanged, still appends every snapshot |
