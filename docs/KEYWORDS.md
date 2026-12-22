# Keywords

Open a saved item in **History → Keywords** to see recurring words and check
where they appear. PineFetch counts text already saved with the item, including
the transcript, [OCR text](OCR.md), captions or post descriptions, and creator
subtitles by language. This works offline and starts no transcription or OCR job.

## Read the counts

A word appears when it occurs **at least five times in total** across the
saved sources. For example, three transcript mentions and two OCR matches
qualify. Choosing **Sources → In OCR** keeps that word visible with an OCR
count of two and a **Total** of five.

- Search across all qualifying words, including those beyond the current page.
  **Load more keywords** shows the next 200.
- Choose **In all available sources** to find words shared by every available
  source. For this filter, creator subtitles count as one source across
  languages. Select an individual subtitle language to narrow the results.
- Select a nonzero count to see occurrences in that source, or **Total** to
  see them across sources. Choose **Show source** to read the highlighted
  passage in context. Timed matches can take you to the corresponding point
  in the saved video when available.

A title visible for several seconds may appear in multiple OCR frames. Each
saved occurrence counts. To reduce these repeats, use **Remove All Duplicates**
in **OCR Text**, then choose **Refresh Keywords**.

## How words are counted

PineFetch groups words case-insensitively and displays the first spelling it
encounters. It keeps words of 2–64 characters containing at least one letter,
skips common English and German stop words and counts different inflections
separately. Results are ordered by descending total, then by normalized word.
