---
description: |
  Progress-recording prompt body for a queued cycle when the iteration reaches
  its context budget: checkpoint the task (or the goal for task-less goal
  iterations), then stop — a fresh iteration continues from the checkpoint.
example_input: |
  {
    "isGoal": false
  }
---
The current Ralph {{#if isGoal}}goal {{/if}}iteration is finished. Record a checkpoint now, then stop working; a fresh iteration continues from it.

{{#if isGoal}}Use ralph_goal checkpoint for planning or review.{{else}}Checkpoint the current task with ralph_todo.{{/if}} Save the current state, key path:symbol findings, verification results, failed approaches and exact next step in a few lines. Do not mark anything complete, modify product code or commit.
