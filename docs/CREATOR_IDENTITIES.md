# Creator identities

The UI passes a History entry ID to the backend. Both the account page and the creator filter use `HistoryFilter::for_account` to select entries with the same `(creator_source, creator_id)`. Without a verified ID the filter selects only the requested entry. Display names and handles never determine membership.

## Accepted metadata

[Metadata::identity](../src-tauri/src/creator_identity.rs) trims and lowercases the platform name and maps `twitter` to `x`.

| Platform                                   | Accepted field                                                                               | Stored ID       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------- |
| YouTube                                    | `channel_id` starting with `UC` followed by 22 ASCII letters, digits, underscores or hyphens | `channel:<id>`  |
| X / Twitter                                | Numeric `channel_id`, then numeric `uploader_id` as fallback                                 | `user:<digits>` |
| TikTok, Instagram, Facebook, Twitch, Vimeo | Numeric `uploader_id`                                                                        | `user:<digits>` |

Numeric IDs must contain 1–32 ASCII digits with at least one nonzero digit. Leading zeros are stripped. Other platforms and missing or ambiguous IDs stay scoped to the entry.

## Persistence and migration

Schema 14 adds the identity columns and `idx_history_identity_order` to `history_entries`. [Completion](../src-tauri/src/completion_store.rs) writes the ID in the History transaction. [Profile resolution](../src-tauri/src/accounts.rs) can fill a missing ID for the selected entry after rechecking its context. It rejects conflicting IDs. Migration preserves legacy name-based snapshots without inferring identities.

`creator_account_insights` uses `(source, creator_id)` as its primary key. Reads prefer the verified identity and fall back to `entry:<history-id>` for that entry alone. Deleting a History entry removes its private snapshot and drops a shared snapshot only when the last matching entry disappears.

## Regression tests

From the repository root, run the identity and account tests for renames, name collisions, platform boundaries, legacy rows and deletion.

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml creator_identity::tests
cargo test --locked --manifest-path src-tauri/Cargo.toml accounts::tests
```
