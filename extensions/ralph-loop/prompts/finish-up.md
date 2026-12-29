---
description: |
  Finish-up prompt body (after the automated prefix) — the progress-recording
  turn at the context budget / goal phase change / model-requested cycle /
  iteration end / loop escape.
example_input: |
  {
    "opening": "The current Ralph iteration has reached its configured context budget. Finish up now, then stop working; a fresh Ralph iteration will continue from the backlog.",
    "categoryClause": "",
    "isAuto": true,
    "manual": false,
    "checkpointHandoff": true
  }
---
{{opening}}

{{#if manual}}Leave changes uncommitted. Do not stage, commit or push.{{else}}Commit only completed, verified work not yet committed. Do not push.{{/if}} Leave unfinished tasks open.
{{#if checkpointHandoff}}For the in-progress task, use ralph_todo (action "checkpoint", task number, concise note) even if just confirming the saved note. Preserve its acceptance criteria.{{else}}Update the in-progress task with ralph_todo (action "update") so its body is self-contained.{{/if}}
Include relevant user constraints, changed paths, current state, verification, failed approaches and the exact next step. For costly research, keep a few verified path:symbol findings and unresolved questions so the next iteration need not rediscover them. For multiple genuinely new work items, use ralph_todo action "add-many" (tasks array{{batchCategoryClause}}); use action "add" (title, body{{categoryClause}}) for one item or unfinished chat work with no task. Never delete or replace existing open tasks. Do not select or start new work. Stop after recording.
