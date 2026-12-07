# Security review for 3.2.4

Checked on 7 December 2026 after the dependency maintenance in PRs #70 and #71.

- GitHub Dependabot: **0 open alerts**, confirmed using the repository alerts API.
  Filelock alerts #28, #29 and #30 are marked fixed. Their affected range is
  `>=4.2.1, <=4.2.12`; the bundled runtime pins the patched `4.3.0` release with
  PyPI hashes. The relocated Whisper runtime passed real offline inference.
  See [GHSA-jcf5-mpj4-xfg8](https://github.com/advisories/GHSA-jcf5-mpj4-xfg8),
  [GHSA-gvhc-qmqx-22pq](https://github.com/advisories/GHSA-gvhc-qmqx-22pq) and
  [GHSA-69rv-9gxw-r2jh](https://github.com/advisories/GHSA-69rv-9gxw-r2jh).
- `npm audit --json`: **0 vulnerabilities** across the locked production and
  development dependencies.
- GitHub secret scanning: **0 open alerts** returned by the repository API.
- GitHub code scanning: the API reports **no analysis found** (HTTP 404).
  This is unavailable coverage, not a clean code-scanning result.

The current all-target Cargo graph resolves upstream GLib `0.22.11`, above the
patched `0.20.0` boundary for
[RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html).
The unused vendored `0.18.5` backport, its Cargo patch and the corresponding
Dependabot exclusion have therefore been removed. The dependency regression
test rejects a vulnerable or non-registry GLib resolution if it returns.

These are dependency and available GitHub alert checks at the stated date;
they do not replace an independent application penetration test.
