# Auto-pilot bench

The fixture for testing the `auto-pilot` skill: one repository that prepared changes are replayed against.

`fixture.patch` is the whole repository as one patch: a small multi-tenant dashboard with an authorization helper, uploads, a webhook receiver, an `AGENTS.md` and its own hooks directory. `buildFixture` in `lib.ts` applies it into a fresh `git init`, so no git host is involved.

## Changing the fixture

Build it, edit it, and export it again:

```
git init -q -b main fixture && cd fixture
git apply --index ../fixture.patch && git commit -qm base
git diff $(git hash-object -t tree /dev/null) HEAD > ../fixture.patch
```
