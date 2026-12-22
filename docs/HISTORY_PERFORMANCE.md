# History performance

## Reproduce the archive measurements

From the repository root, run the [archive test](../src-tauri/src/history_archive_tests.rs)
with output enabled and a single test thread.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml \
  history_archive_tests::integration_large_archive_query_measurements \
  -- --nocapture --test-threads=1
```

The test creates a temporary SQLite file with 200,000 synthetic rows split
evenly between YouTube and TikTok. One uploader has 20,000 entries. Every
seventh row lacks a completion timestamp.

Each query reads 20 entries followed by a cursor request for the next page.
The test covers the first History page, offset 180,000, a source filter and an
exact uploader filter at offsets 0 and 18,000. It measures aggregate statistics
separately. Compare the printed times on the same machine and Cargo profile.
Record the commit and repeat runs to distinguish cache effects from regressions.

For these cursor requests, the test requires fewer than 5,000 SQLite virtual
machine steps for the page, zero count steps and at most four sort operations.
Elapsed times are diagnostic. The fixture measures backend reads only.

## Preserve pagination semantics

[History queries](../src-tauri/src/history_query.rs) sort by
`COALESCE(completed_at, created_at)`, then `created_at`, then `id`, all descending.
The first request computes the total. Return the opaque cursor unchanged with
the same filters and offset zero. It carries the sort keys, initial total and
filter signature. Restart from the first page after filter changes or to refresh
the total after edits. Traversal reads live data.

Continuation queries seek across three disjoint ranges for earlier IDs at tied
timestamps, earlier creation times at the same effective time and older effective
times. Each range reads at most one extra row beyond the page size. Enrich only
the selected page with related metadata.

Literal substring searches use `pinefetch_contains` with Unicode normalization
and case folding. They may scan candidates. Tag filters can count membership
to choose a query plan even on continuation pages. Measure these paths separately
from the exact uploader fixture.

## Additional checks

Run the full archive suite for tied timestamps, cursor validation and Unicode
search. Exercise tag planning and database contention separately. Use the UI
suite for browser behavior.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml history_archive_tests
cargo test --locked --manifest-path src-tauri/Cargo.toml tags_tests
cargo test --locked --manifest-path src-tauri/Cargo.toml db_contention_tests
npm run test:ui
```
