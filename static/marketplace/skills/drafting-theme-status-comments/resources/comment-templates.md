# Theme Status Comment Templates

Replace `MM/YYYY` with the status month and `X` with the number of delayed sprints.

## On schedule

```
📆 MM/YYYY status: In work on schedule.
```

## All sub-tasks complete (comment, then close the theme)

```
📆 MM/YYYY status: All sub-tasks completed. Closing this theme.
```

The wording is a default. Adjust it to match how the team words close-out comments.

## Delayed

```
📆 MM/YYYY status: Task is delayed X sprints.

**Why was the task delayed?**
<explanation>

**What is the impact of the delay?**
<explanation>
```

### Guidance for the two sections

**Why was the task delayed?** Provide a complete explanation.
- If resource related, explain why the resources are impacting the task (for example, resources pulled to support another effort; loss of resources due to RTO, vacations, or staff leaving).
- If technical issues, explain what the issue is and what is being done to resolve it. Write it at a level you would brief upper management.
- If working higher priority tasks, list what those higher priority tasks are.

**What is the impact of the delay?** Provide a complete explanation.
- If there is an impact, identify who or what is impacted and what the impact is:
  - Impact to mission need date for customer requested changes (RLIs) and/or an incremental or standard software release. What is the impact to the customer, schedule and cost? Is there a workaround in place? Has this been coordinated with the customers?
  - Whether the delay will or may impact the TRR/DDR dates. What is the impact to customers, schedule and cost? Has this been coordinated with customers?
  - Whether the delay will result in or risk deferral or descope of non-customer-requested RLIs in order to maintain TRR/DDR dates. Which RLIs are at risk and what are the technical, schedule and cost impacts?
- If there is no impact, explain why. Examples:
  - Adding resources next month to get back on schedule with no impact to cost.
  - Remaining tasks are smaller scope and will take less time.
  - Will perform the following tasks in parallel to remain on schedule.

### Draft file format

```
---
theme: NASA-PDS/<repo>#<number>
action: comment+retarget
newTargetDate: YYYY-MM-DD
unresolvedPlaceholders: 2
---
📆 MM/YYYY status: Task is delayed X sprints.

**Why was the task delayed?**
- 1 of 7 sub-issues still open: <link>. [HUMAN: why is it still open?]

**What is the impact of the delay?**
[HUMAN: impact to customers, schedule and cost, or why there is none]
```

Only the text below the front matter is posted. Unresolved `[HUMAN: ...]` placeholders block posting.
