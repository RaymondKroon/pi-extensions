---
description: Closing-step bullet for the iteration prompts — what happens after a completed task, per cycle policy.
example_input: |
  {
    "policy": "milestone",
    "task": false
  }
---
- {{#if (eq policy "manual")}}Leave commits to the user. Do not stage, commit or push. {{else if (eq policy "milestone")}}Group related tasks into coherent, verified local commits. Commit completed, verified work before any handoff or stop. Do not push. {{else}}Commit the completed task locally in a single commit. Do not push. {{/if}}{{#if task}}This is the last step of the iteration: stop working{{#unless (eq policy "manual")}} when the commit is made{{/unless}}.{{else}}If work remains, continue with the next open task unless told to finish up.{{/if}}
