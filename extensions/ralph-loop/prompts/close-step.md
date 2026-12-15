---
description: Closing-step bullet for the iteration prompts — what happens after a completed task, per cycle policy.
example_input: |
  {
    "commit": true,
    "task": false
  }
---
- {{#if commit~}}Commit the completed task locally in a single commit. Do not push. {{/if}}{{#if task~}}This is the last step of the iteration: stop working when the commit is made.{{~else~}}After committing, continue with the next open task unless told to finish up.{{~/if}}
