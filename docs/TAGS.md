# Tags

Use tags to collect related videos, audio files and transcripts across sources.
A saved item can belong to several collections.

## Tag a saved item

1. Right-click an item in **History** and choose **Manage Tags**, or open
   **Overview → + Add Tag**.
2. Search for a tag and select it to add or remove it. Each change saves
   immediately. The picker stays open so you can select more tags.
3. To make a tag here, choose **Create new tag**, enter a name, pick a color
   and choose **Create & Add**. If the assignment fails after creation,
   **Retry Add** reuses the saved tag.

Open **Tags → Create Tag** in the sidebar for the full editor, including a
custom HEX color and an optional description of up to 500 characters. Names
can contain up to 80 characters. PineFetch trims surrounding whitespace and
checks for duplicates using Unicode normalization and case folding, so
`Straße` and `STRASSE` count as the same name.

## Find a collection

In **History → Filters**, combine **Tag** and **Source** with your search.
In **Tags**, search names and descriptions, then open a tag to explore it.

- **Content** shows the items you tagged, newest first.
- **Accounts** groups those items by platform and verified creator ID. A
  renamed creator stays together. Unverified entries stay separate even if
  their display names match. Items without a usable creator name or platform
  remain in **Content** only.

Tagging one video leaves the creator's other videos unchanged. Account counts
come from the items currently carrying the tag.

## Edit or remove a tag

PineFetch stores tags in the local SQLite table `tags` and assignments in
`history_entry_tags`. **Edit Tag** preserves the tag ID and all assignments.

- Select **×** on a tag chip to remove it from one item.
- **Delete Tag** removes the tag and all its assignments. Saved items and
  media files remain intact.
- Removing a History entry clears its assignments. Unused tags stay available
  in **Tags**.
