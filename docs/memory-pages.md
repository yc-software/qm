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

The web UI's **Tell QM what to change** bar sends the request to the utility model
(`src/memory/page-proposal.ts`), turns its reply into changes and applies them; a question
about what the notebook holds is answered instead. **Organize** files unfiled facts the same
way, a pass at a time. Both return the undo list, which the page offers as **Undo**.

The model is shown every page's title, kind and summary, and the facts of open pages only:
the page the person has open, and any page the model asks to see before it answers. A request
therefore costs the pages it concerns, not the whole notebook, and it can only name facts the
model was shown.

An Organize pass takes the next unfiled facts in id order, starting after the fact named by
`after`, for as long as their text fits the utility model's own limits: its prompt budget
(half of what its context window leaves after the reply, the rule conversation history
uses) and its reply limit, since in the worst case the reply gives every fact a page of its
own. A fact longer than that goes in a pass of its own. The answer carries `next` while facts
remain, and the page repeats passes until there is none, so a pass that files nothing does
not hold back the facts after it.

## Summaries

A page's summary is one sentence written from the facts on the page; later work chooses pages
by it, so it has to stay true.

- When a fact leaves a page or is reworded, by any route (the pages view, the flat list, the
  memory tool, a tidy), the page's summary is cleared in the same transaction: it may still
  describe what the page no longer holds. Undo restores the summary together with the fact.
- After a typed request or an Organize pass has changed the facts on a page, a second model
  request writes that page's summary: from all of its facts when the summary was cleared, or
  by extending it with the facts just added. Which pages changed is read from the notebook
  before and after, not worked out from the change list. If that request fails the change
  stands and the cleared summaries stay empty until the page next changes.
- A page the reader can only partly see keeps the summary it has, and the undo list handed to
  that reader leaves it out; only someone who sees all of its facts rewrites it.

## Disclosure

A reader sees a page's facts under the same per-fact rules as everywhere else. A page whose
facts the reader may only partly see is listed without its summary and cannot be retitled,
resummarized or removed by them; a page none of whose facts they may see is not listed.

Restoring a removed fact or page (which is what Undo sends) is refused unless the reader may
see every fact it brings back.

A bot's notebook is read by anyone holding a role on the bot and changed by its owners and
write holders.

## Other providers

`pages` and `changePages` are optional `MemoryService` methods. The built-in notebook
implements them, and the provider router sends them to the provider that manages the scope
(the first route with `manage` enabled, see [memory providers](./memory-providers.md)). A
provider that keeps its own pages can serve the same web UI by implementing both.
