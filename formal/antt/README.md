# Pixelgate Formal Verification Suite (Anthropic AnTT)

Machine-checked mathematical proofs for `pixelgate`'s pure decision cores written in [AnTT](https://github.com/anthropics/rattle/tree/main/antt) (Anthropic's Cartesian cubical dependent type theory proof assistant).

## Scope & Verified Invariants (6 modules, 44 declarations, 19 theorems, 0 axioms, 0 holes)

| Module | Models TypeScript File | Proven Theorems |
| :--- | :--- | :--- |
| `src/Cls.antt` | `src/cls.ts` (`computeSessionWindowCls`, `evaluateCls`) | `cls-step-preserves-inv`, `cls-fold-preserves-inv`, `cls-score-le-total`, `cls-recent-input-ignored`, `cls-exceeded-sound`, `cls-unsupported-explicit` |
| `src/Layout.antt` | `src/layout.ts` (`partialOverlap`, `MAX_PROBLEMS` cap) | `partial-overlap-irrefl`, `partial-overlap-containment-left`, `partial-overlap-containment-right`, `partial-overlap-symm`, `layout-cap-conservation` |
| `src/Outcome.antt` | `src/outcome.ts`, `src/report.ts` (`determineOutcome`, `failOn` gate) | `ci-none-never-writes-baseline`, `error-takes-precedence`, `unstable-never-writes-baseline`, `approve-cannot-bypass-gating-check` |
| `src/Stress.antt` | `src/stress.ts` (`evaluateStressDiff`) | `stress-no-regression-zero-delta`, `stress-strict-worsening-detected`, `stress-clean-no-finding` |
| `src/Handoff.antt` | `src/handoff.ts` (`clampWords` tight budget) | `handoff-respects-budget`, `handoff-preserves-under-budget` |

> **Honest boundary:** `pixelgate` runs on TypeScript/Node.js rather than Rattle, so these AnTT modules formally verify exact mathematical models of the pure decision algorithms (and are paired with real-Chromium mutation tests in `test/*.test.ts`).

## How to Re-Check Locally

1. Build AnTT from [`anthropics/rattle`](https://github.com/anthropics/rattle) with overflow checks enabled:
   ```bash
   cd /path/to/rattle/antt
   RUSTFLAGS="-C overflow-checks=yes" cargo build --release -p antt
   ```
2. Point `antt-project.json` at your local `rattle/antt` checkout and check without cache:
   ```bash
   cd formal/antt
   sed "s|ANTT|/path/to/rattle/antt|g" antt-project.json.example > antt-project.json
   /path/to/rattle/antt/target/release/antt check --no-cache src
   /path/to/rattle/antt/target/release/antt report --no-cache src
   ```
