# Memory pages

A notebook's facts can be filed onto **pages**: a titled group of facts with a kind
(`profile`, `topic`, `area` or `person`) and a one-sentence summary. Pages are how people
read and steer memory in the web UI (`/memory` for a person, a bot's **Memory** for its
`persona:<id>` notebook). Facts stay the unit of capture, search and disclosure, and a fact
that is on no page is simply unfiled. With `hybrid_memory` on, turns also recall pages (see
[Recall](#recall)); fact recall is unchanged.

Pages are behind the `hybrid_memory` feature flag, checked for the person viewing and, for
turns, the person acting. With it off, `/memory` is the flat fact list, a bot has no
**Memory**, the page routes answer 403 `feature_disabled`, and from the next message turns
carry no page index and attach no pages. Turning it off keeps saved pages and the facts filed
on them.

## Storage

- `memory_pages`: `id`, `scope_id`, `kind`, `title`, `summary`, `created_at`, `updated_at`,
  `deleted_at`. A live title is unique within a scope, ignoring case.
- `memory_facts.page_id`: the page a fact is filed on, or NULL.

Removing a page marks the page and the facts on it deleted at the same instant; restoring it
brings back the facts removed with it and no others.

## Changes

`MemoryService.changePages(scope, changes)` applies a list of changes in one transaction and
returns the list that undoes them. A change creates or updates a page, removes or restores a
page, adds or rewords a fact, moves facts between pages, or removes or restores facts
(`PageChange` in `src/memory/pages.ts`). If one change cannot apply, none do. New and reworded
facts are classified like any other write, and a reworded fact keeps its provenance.

The web UI's **Tell QM what to change** bar sends the request and the notebook the person
can see to the utility model (`src/memory/page-proposal.ts`), turns its reply into changes
and applies them. **Organize** files unfiled facts the same way, a pass at a time. Both return
the undo list, which the page offers as **Undo**.

An Organize pass takes the next unfiled facts in id order, starting after the fact named by
`after`, until their text reaches 8,192 tokens: the reply names every fact it files, and 8,192
tokens is the reply length QM assumes of a model whose limits it does not know
(`DEFAULT_MAX_TOKENS`). A fact longer than that goes in a pass of its own. The answer carries
`next` while facts remain, and the page repeats passes until there is none, so a pass that
files nothing does not hold back the facts after it.

## Summaries

A page's summary is one sentence written from the facts on the page; later work chooses pages
by it, so it has to stay true.

- When a typed request or an Organize pass changes the facts on a page, a second model request
  writes that page's summary before anything is applied: from all of its facts when one was
  reworded or left, or by extending the current summary with the facts just added. A page with
  facts and no summary gets one in the same request. If that request fails, nothing is changed.
- When a fact leaves a page by any route (moved, forgotten, deleted from the flat list or by a
  tidy), the page's summary is cleared in the same transaction, because it may still describe
  the fact that left. Undo restores the summary together with the fact.
- A page the reader can only partly see keeps the summary it has; only someone who sees all of
  its facts rewrites it.

## Disclosure

A reader sees a page's facts under the same per-fact rules as everywhere else. A page whose
facts the reader may only partly see is listed without its summary and cannot be retitled,
resummarized or removed by them; a page none of whose facts they may see is not listed.

A bot's notebook is read by anyone holding a role on the bot and changed by its owners and
write holders.

## Other providers

`pages` and `changePages` are optional `MemoryService` methods. The built-in notebook
implements them, and the provider router sends them to the provider that manages the scope
(the first route with `manage` enabled, see [memory providers](./memory-providers.md)). A
provider that keeps its own pages can serve the same web UI by implementing both.

## Recall

`hybrid_memory` is checked for the person acting on the turn, as `auto_pilot` is. When it is
on (`src/memory/page-recall.ts`):

- Pages are read from the notebooks fact recall reads for the conversation, through the same
  disclosure as facts. A veiled page (one with a fact the whole audience may not read) is left
  out.
- The system prompt ends with a **Memory pages** block: one line about using memory pages,
  then `profile` pages in full (each clipped to 3,000 characters), then every other page as one
  line of title, ID and summary, ordered by notebook then page ID. The block holds at most 200
  page lines and 25 KB; pages that do not fit are counted in one closing line. Profile pages come from every notebook the turn reads: the conversation's own notebook (the person's in a DM, the conversation's in a shared conversation, or instead a bot's own when the bot is pinned to the conversation and everyone in it is internal, or when the bot itself is acting), plus the org and team notebooks. The page routes write only personal and bot notebooks, so today only those can hold profile pages. The 25 KB budget bounds them all together.
- For a person's message of more than one word (a turn whose origin is `human` or `direct`
  and that is not a session-to-session message, other than an approval or an app edit; cron,
  webhook and other automated turns get the index but no selector), a selector model (`PI_PAGE_SELECTOR_MODEL`,
  default `claude-sonnet-5-5`) starts beside the turn and picks up to five listed pages not
  yet attached, or read with the `memory` tool, in the conversation. If the provider refuses
  it, the deployment's fallback model is tried once, the same way compaction falls back, but
  only when its input price is no higher than the selector model's. If no credential serves
  the selector model, or the fallback is not tried or also fails, the turn gets no pages.
- At the first model call after the selector finishes, its pages are read again under the
  same disclosure and appended once, in full, as a hidden `Wake` item whose `memoryPages`
  lists their IDs, so later turns skip them. A turn that makes no later call gets none.
- The turn's reply records `memoryPageRecall`: pages listed, always on and left out, outcome,
  skip or failure reason, selector model, latency, and the pages selected and attached.
- The `memory` tool reads one page in full with `read` and `page`.
