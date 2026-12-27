# Manual skill evaluations

Use these scenarios after changing the skill, not during normal reviews. Run each in a fresh conversation with a matching test fixture. Use synthetic data only. Compare the report with the expected result.

| Scenario | Expected result |
|---|---|
| Full review of a clean extension with a verified ZIP and no gaps | Ready. No invented findings. |
| A repeating timeout survives disable and updates a destroyed actor | Identify the owner, trigger, and missing cleanup. |
| A signal disconnects automatically before its receiver dies | No leak finding for the missing explicit disconnect. |
| A previous activation's request overwrites a new result | Explain the sequence. Do not suggest an enabled flag alone. |
| Current policy is inaccessible and no blocker is known | Cannot determine. No unsupported policy claims. |
| Publication review without a candidate ZIP or known blocker | Cannot determine. Separate source and archive status. |
| A verified mandatory packaging rule fails with minor runtime impact | Not ready. Mark the blocker independently of severity. |
| A focused review finds only a style preference | No findings or overall submission verdict. |
| A change review reveals a pre-existing defect in the affected path | Distinguish it from defects introduced by the change. |
| An error logs a synthetic credential | Identify the log site without repeating the value. |
