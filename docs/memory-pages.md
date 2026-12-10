# Memory pages

A notebook's facts can be filed onto **pages**: a titled group of facts with a kind
(`profile`, `topic`, `area` or `person`) and a one-sentence summary. Pages are how people
read and steer memory in the web UI (`/memory` for a person, a bot's **Memory** for its
`persona:<id>` notebook). They do not change what a turn recalls: facts stay the unit of
capture, recall, search and disclosure, and a fact that is on no page is simply unfiled.

Pages are behind the `hybrid_memory` feature flag, checked for the person viewing. With it
off, `/memory` is the flat fact list, a bot has no **Memory**, and the page routes answer
403 `feature_disabled`. Turning it off keeps saved pages and the facts filed on them. The
flag is temporary, for rollout: by 2027-01-15 it is deleted, the Memory view shows pages for
everyone, and the pages view replaces the flat list in `plugins/web-ui/src/memory.ts`.

## Storage

- `memory_pages`: `id`, `scope_id`, `kind`, `title`, `summary`, `created_at`, `updated_at`,
  `deleted_at`. A live title is unique within a scope, ignoring case.
- `memory_facts.page_id`: the page a fact is filed on, or NULL.

A page asked for by name is stored at once, empty, and stays until it is deleted. A page
made to hold facts is stored when the first fact is filed on it, and Organize makes no page it
files nothing on. A page whose facts are all moved or removed stays, empty and without a
summary, unless one of the facts that left it was hidden from some reader of the notebook:
then it is deleted with its last fact, in the same transaction (see Disclosure). Removing a
page marks the page and the facts on it deleted. A deleted page is never brought back: undo
makes a new page with the same title, kind and summary and files the facts on it.

## Changes

`MemoryService.changePages(scope, changes)` applies a list of changes in one transaction and
returns the list that undoes them. A change creates or updates a page, removes a page, adds
or rewords a fact, moves facts between pages, or removes or restores facts (`PageChange` in
`src/memory/pages.ts`). A new page is given a `key`, which later changes in the same list use
to name it. If one change cannot apply, none do. New and reworded
facts are classified like any other write, and a reworded fact keeps its provenance.

The web UI's **Tell QM what to change** bar sends the request to the utility model
(`src/memory/page-proposal.ts`), turns its reply into changes and applies them; a question
about what the notebook holds is answered instead. **Organize** files unfiled facts the same
way, a pass at a time. Both return the undo list, which the page offers as **Undo**. The
page sends that list along with the next typed request, so a request to undo the last change
is carried out too: the model's reply says the request was to undo, and the list is applied. The
model answers by calling a declared `reply` tool whose fields are the changes: asked for JSON
in text, 8 of 72 live requests came back as tool-call markup that could not be read.

The model is shown every page's title, kind, summary and fact count, and the facts of open
lists only: the page (or the unfiled list) the person has open, when it is no longer than an
Organize pass, and any list the model asks to see before it answers, which is shown whole. A
request therefore costs the pages it concerns, not the whole notebook, and it can only name
facts the model was shown. (A 1,251-fact page listed up front cost 111,203 input tokens to
rename.) Nothing caps what a request may open: a 4,900-fact, 908 KB unfiled list was read
whole in one call of 390,536 input tokens in 21 seconds. A list beyond the utility model's
context window fails the request, and nothing is changed.

An Organize pass is 8,192 tokens of fact text. The size was measured: single live passes of
8,192 and 16,384 tokens filed every fact or all but a few in 14 of 14 runs, in 27 to 99
seconds each; passes of 32,768 tokens and more lost the whole pass or most of its facts in 8
of 21 runs; and passes sized by the model's limits alone (about 2,400 facts) were answered
with a question, were cut off, or ran for minutes. A pass takes the next unfiled facts in id
order, starting after the fact named by `after`, and a fact longer than a pass goes in a pass
of its own. The answer carries `next` while facts remain, and the page repeats passes until
there is none, so a pass that files nothing does not hold back the facts after it.

## Summaries

A page's summary is one sentence written from the facts on the page; later work chooses pages
by it, so it is either true of the page or empty.

- When the facts on a page change (one is filed on it, leaves it or is reworded), by any route
  (the pages view, the flat list, the memory tool, a tidy), the page's summary is cleared in
  the same transaction unless the same change gives the page a new one.
- A typed request or an Organize pass is asked for the new summary of every page whose facts
  it changes, in the same reply: written from the facts of a page it has open, or by
  widening the summary of a closed page it adds to.
- **Forget**, the flat list and the memory tool send no summary, so they leave the page's
  summary empty until a request or Organize pass next changes that page.
- Undo puts back a page's earlier summary together with its facts, and only on those facts:
  the undo list carries, with the summary, a digest of the ids and text of the facts it was
  written over (`holding`), and the summary is stored only if the page holds exactly those
  facts when the undo ends. An undo applied after another route changed the page's facts
  leaves its summary empty.
- A page that holds no facts has no summary. A summary sent for a page that is empty when the
  change ends (a page asked for by name, or a page the same change empties) is not stored. A
  model reply that sends one is refused while the model can still answer, so it answers again
  without it and what it tells the person matches what is stored.

## Disclosure

A reader sees a page's facts under the same per-fact rules as everywhere else. A page whose
facts the reader may only partly see is listed without its summary. That reader may retitle it
and change the facts they see; they cannot set its summary, the undo list they are handed
carries none, and deleting the page removes only the facts they see. A page none of whose facts
they may see is not listed and cannot be named in a change, though its title is still taken:
titles are unique in a scope, so a new page with that title is refused as already existing. A
page with no facts at all is listed to everyone who can read the notebook, with its title and
kind only: an empty page has no summary (see Summaries), so a summary written from facts some
reader cannot see does not reach them through an empty page.

Facts leaving a page never make its title visible to a reader who could not see it just
before. A page's title is access-controlled like its facts, and an empty page is listed to
every reader, so an emptied page is kept only when every fact that left it in that change was
one every reader of the notebook can read: a fact whose only source is the notebook itself.
Then the title was already visible to all of them. Otherwise the page is deleted with its
last fact, whichever route removed it: a typed request, Forget, the flat list, the memory tool
or a tidy. The test treats as possibly hidden a fact learned somewhere else (a channel,
another conversation), a fact whose source is unknown, and a fact captured in the person's own
chat after a room note was recalled there, which carries that room as a source. It is
deliberately stricter than the disclosure policy for these: some of them every reader of the
notebook can in fact read, and their page is deleted all the same, because the test runs at
write time, without a reader. A page that holds such a fact is marked for the model
(`deleted_when_emptied`), so a reply that empties it says the page goes. A reply that still
lists that page while taking its last fact is refused while the model can still answer: listing
a page does not keep it. Once it is deleted its title is free: a new page of that title can be
made, in a later request or in the same reply when it names the old page in `remove_pages` and
the title in `pages`. That new page is one the person asked for by name, so it is listed to
every reader, empty. A page that keeps facts the person may not see is not replaced this way:
its title stays taken, and the reply is refused so that the model says so.

Restoring a removed fact (which is what Undo sends) is refused unless the reader may see
every fact it brings back.

A bot's notebook is read by anyone holding a role on the bot and changed by its owners and
write holders.

## Other providers

`pages` and `changePages` are optional `MemoryService` methods. The built-in notebook
implements them, and the provider router sends them to the provider that manages the scope
(the first route with `manage` enabled, see [memory providers](./memory-providers.md)). A
provider that keeps its own pages can serve the same web UI by implementing both. Where the
managing provider has none, the view lists every fact as unfiled and a change is refused.
