# Personal-scope deja-vu memory provider

Engineers running QM often already work in local coding agents (Claude Code, Codex, Cursor, OpenCode) on the same machine. When someone hits a recurring failure or revisits an architectural tradeoff in QM, the prior fix and rejected options already sit in local agent transcripts that QM's built-in notebook cannot read.

I built [deja-vu](https://github.com/vshulcz/deja-vu), a single-binary local search index over transcripts from 53 coding agents (SQLite FTS5 + BM25, zero LLM calls). It fits QM's existing external provider contract as a strictly personal-scope source:

1. CLI provider (mirroring `type: "memorable"`): call `deja recall` on personal turns and `deja remember` on explicit writes, feeding snippets into QM's `untrusted-data` prompt block under the turn budget.
2. MCP personal brain preset (mirroring `gbrain-v1`): connect to `deja mcp --http 127.0.0.1:8788` bound only to `personal` (`personal:<principal id>`).

To preserve scope isolation (#3208), a `deja` provider entry should reject shared scopes (`channel`, `group`, `team`, `org`) at config validation so local transcripts from a user's machine can never leak into shared conversations.

Happy to open the implementation PR once you decide whether the CLI provider or MCP brain preset fits QM's roadmap better.
