---
description: |
  Iteration prompt body (after the automated prefix) for all five iteration
  modes: auto, ralph, goal planning / execution / re-evaluation. Branches on
  isAuto, then isGoal, then phase.
example_input: |
  {
    "loopWord": "loop",
    "isAuto": false,
    "isGoal": false,
    "phase": "",
    "contextNote": "This is the first iteration of the Ralph loop in this session. Start with a clean review of the repository.",
    "category": "",
    "backlogNote": "The backlog is accessible with the ralph_todo tool.",
    "goalBlock": "",
    "categoryScope": "",
    "closeStep": "- Commit the completed task locally in a single commit. Do not push. After committing, immediately go back to the first step and start the next open task. …",
    "decisionNote": "If work is blocked or needs a product, security, legal, … decision, call the ralph_request_decision tool with one precise question. It pauses Ralph in this session …"
  }
---
Run the Ralph {{loopWord}} for this repository. {{contextNote}}

{{#if isAuto}}
Work across all lists. Record new work in your category "{{category}}".
{{else}}
{{backlogNote}}
{{/if}}
{{#if isGoal}}
{{goalBlock}}

{{/if}}
{{#if (eq phase "planning")}}
This is a planning iteration: the goal is open and the backlog has no tasks yet.
Decompose the goal into small, ordered tasks covering every acceptance criterion. Record the plan as a new list with ralph_todo. Do not implement the goal in this iteration. Report the list name and task count.
{{else if (eq phase "re-evaluation")}}
This is a re-evaluation iteration: the goal is open and every planned task is complete.
Verify every acceptance criterion of the goal against the repository and the running product where applicable. Run required checks. Inspect visual criteria in the running product when possible. Include visual/manual observations with steps, expected and actual results; mark anything requiring human judgment needs-human. Do not claim a missing required artifact or a known failure. For known failures, reopen or add tasks for the missing work to the plan's list. Otherwise complete the goal with ralph_goal and evidence for user review.
{{else}}
{{#if isGoal}}
You are executing the goal: keep the plan honest; add or adjust tasks to the plan's list as needed. Never add a task whose only purpose is verifying work that is already complete and committed.
{{/if}}
{{#if resumePacket}}
{{resumePacket}}
Check the named files and findings against the worktree, then continue from the checkpoint.
{{else}}
Call ralph_todo with action "next" to get the next open task{{categoryScope}}.
{{/if}}
{{#if isGoal}}
When the plan is complete, stop after committing for goal review.
{{else}}
If there are no open tasks, do the work the user asked for in chat (if any); do not invent backlog work.
{{/if}}
- Add focused tests and run every quality command required by the backlog.
- Checkpoint costly findings. Only after all acceptance criteria pass, complete the task with a concise note (outcome and verification).
{{closeStep}}
{{/if}}

{{decisionNote}}
