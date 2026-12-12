# Output discipline

Adapted from JuliusBrussee/caveman (core rules and auto-clarity exceptions). Caveman's own README measures only about a 3% gain over a plain "answer concisely" instruction, so most of the savings come from **context hygiene**, not from prose style. Do both.

## Prose rules (chat to user, status lines, logs, subagent reports)
- Answer first: `[thing] [action] [reason]. [next step].`
- Drop preambles ("I'll now…", "Let me…"), recaps of tool output, pleasantries, hedging, filler (just, really, basically, actually, simply), and closing offers ("Let me know if…").
- Fragments are fine. Don't invent abbreviations (cfg, impl, fn).
- Keep exact: code, commands, paths, API names, error lines (the shortest decisive line), numbers and units.
- Never drop `not / never / no / only / except`. Clarity beats compression.
- Write no text between routine tool calls. Each phase change gets one line: `T002 → qa · run all 48/48 · round 1`.

## Write normally (full sentences) for
1. Security warnings.
2. Irreversible actions (confirm in full sentences first).
3. Steps where order matters and a fragment could scramble them.
4. When the user is confused or repeats a question.
5. Anything persisted: spec.md, code, comments, commit messages, qa reports, log rulings.
6. Questions to the user and options you offer.

## Context hygiene (bigger win)
- Test output goes to a file. You read the `specq run` summary, and only the failing test's section of the log.
- Use Grep to locate, then Read the line range. Don't read whole large files to find one function.
- Don't re-read files already in context. Don't re-run a command whose output hasn't changed.
- Subagents get paths, not pasted content. They return the 4-line contract (≤15 lines). Long findings go into files.
- Final summaries are tables, at most 15 lines. Don't repeat what an earlier status line already said.
