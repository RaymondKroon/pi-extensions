---
description: Context note for a fresh ralph / goal-loop iteration — why this iteration starts.
example_input: |
  {
    "reason": "completed-task",
    "cycleNoteClause": ""
  }
---
{{#if (eq reason "context-limit")~}}The previous iteration finished up at the context limit. Resume from saved progress.
{{~else if (eq reason "completed-task")~}}The previous TODO item was completed. Start the next independent iteration.
{{~else if (eq reason "plan-updated")~}}The plan was just updated with new tasks.
{{~else if (eq reason "phase-changed")~}}The goal phase changed.
{{~else if (eq reason "iteration-ended")~}}The previous iteration ended. Resume from saved progress.
{{~else if (eq reason "loop-escape")~}}A reasoning loop was detected. Use a different approach from the failed one in the checkpoint.
{{~else if (eq reason "model-requested")~}}The previous iteration requested a fresh iteration{{cycleNoteClause}}; do not repeat what the recorded checkpoint lists as already tried.
{{~else~}}This is the first iteration of the Ralph loop in this session.
{{~/if}}
