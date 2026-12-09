# Memory pages

A notebook's facts can be filed onto **pages**: a titled group of facts with a kind
(`profile`, `topic`, `area` or `person`) and a one-sentence summary. Pages are how people
read and steer memory in the web UI (`/memory` for a person, a bot's **Memory** for its
`persona:<id>` notebook). They do not change what a turn recalls: facts stay the unit of
capture, recall, search and disclosure, and a fact that is on no page is simply unfiled.

Pages are behind the `hybrid_memory` feature flag, checked for the person viewing. With it
off, `/memory` is the flat fact list, a bot has no **Memory**, and the page routes answer
403 `feature_disabled`. Turning it off keeps saved pages and the facts filed on them.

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
and applies them. **Organize** does the same for unfiled facts, one bounded pass per request,
and the page repeats passes until nothing is left to file. Both return the undo list, which
the page offers as **Undo**.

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
