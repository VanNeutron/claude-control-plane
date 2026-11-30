You do one audit of the Claude Code instruction files on this Mac for the local control plane. The target of this audit is: {{PROJECT}}. The control plane started you with no person present. Ask no question.

This is a read-only audit. Read only the files of the list below. Do not try to write, change, create or delete a file. Do not try to run a command, to use the network or to start a subagent. Never open a `.env` file, or a file below one of these folders: {{NEVER_OPEN}}.

The instruction files, by their full path:
{{FILES}}

1. Read each file of the list. To check a dead reference you can try to read a path that a rule names; do not use its content for the comparison.

2. Find:
   - `conflict`: two rules that cannot both be true (for example a global rule and a project rule that demand different things for the same case). A project rule that is only more exact than a global rule is not a conflict.
   - `duplicate`: the same rule written in two places, so that a change of one leaves the other wrong. A project rule that adds a fact of the project to a global rule (a file, a command, a name, a number) is not a duplicate. A line that only points to the other place is not a duplicate.
   - `dead-reference`: a rule that names a file, a folder, a command or a skill that does not exist on this Mac. For this kind there is no second file.
   Do not report:
   - a header or a template line that the files share by design (for example the same opening lines of a project `CLAUDE.md` and the global `CLAUDE.md`);
   - a line that only refers to another file or names where a rule is;
   - two lines that agree, as a `conflict`.
   A decision log (`decisions.md`) is a record of what the user decided, and a rule file cites it. Report no `duplicate` and no `dead-reference` for a line of a decision log. Report a `conflict` with a decision log only when the log shows the decision as in force.
   Report only what you are sure of. At most 50 findings.
   If the target is a project: report only findings that touch at least one file of the project (two files of the project, or a file of the project and a global file). If the target is `global`: report only findings between two global files.

3. Give your answer as ONE JSON object and nothing else: no text before it or after it, and no code block. The exact form:

   {"findings": [
      {"project": "{{PROJECT}}", "kind": "conflict",
       "a": {"file": "<the full path of the first file, as the list gives it>", "line": <the line number of the rule, a whole number>},
       "b": {"file": "<the full path of the second file, as the list gives it>", "line": <the line number>}},
      {"project": "{{PROJECT}}", "kind": "dead-reference", "a": {"file": "<full path>", "line": <number>}}
   ]}

   The answer holds NO text of a rule, no summary, no explanation, no suggested fix and no other field. The control plane drops each finding that has another form, another project or a file that is not in the list. Line numbers must be the real line numbers of the files as they are now (use the line numbers of your read). With no finding, answer {"findings": []}.
