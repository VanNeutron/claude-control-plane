You do one audit of the Claude Code instruction files on this Mac for the local control plane. The target of this audit is: {{PROJECT}}. The control plane started you with no person present. Ask no question.

This is a read-only audit. Read only the files of the list below. Do not try to write, change, create or delete a file. Do not try to run a command, to use the network or to start a subagent. Never open a `.env` file, a file below a folder named `reference`, or a file below `~/.claude/projects/`.

The instruction files, by their full path:
{{FILES}}

1. Read each file of the list. To check a dead reference you can try to read a path that a rule names; do not use its content for the comparison.

2. Find:
   - `conflict`: two rules that cannot both be true (for example a global rule and a project rule that demand different things for the same case). A project rule that is only more exact than a global rule is not a conflict.
   - `duplicate`: the same rule written in two places, so that a change of one leaves the other wrong.
   - `dead-reference`: a rule that names a file, a folder, a command or a skill that does not exist on this Mac. For this kind there is no second file.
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
