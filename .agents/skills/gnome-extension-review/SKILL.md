---
name: gnome-extension-review
description: Review GNOME Shell extensions for extensions.gnome.org (EGO) compliance, lifecycle safety, GJS correctness, Shell compatibility, security, performance, and accessibility. Use for full audits, change reviews, focused reviews, and pre-submission checks.
---

# GNOME Shell extension review

Review the extension without changing it. Investigate broadly. Report only problems that the evidence supports.

## 1. Set the scope

Read the project instructions. Select the mode from the request:

- **Full** (default): Review the extension and any available distribution archive.
- **Change**: Compare against the requested baseline. Trace affected callers and cleanup paths. Report new defects separately from relevant pre-existing defects.
- **Focused**: Review the requested concern and the paths that affect it.
- **Publication**: Review the complete extension, current EGO requirements, and the exact ZIP intended for submission.

Identify the intended behavior, supported versions in `metadata.json`, entry points, shared modules, schemas, dependencies, and build steps. Determine how the source becomes the distributed code. Do not assume an existing ZIP matches the checkout.

## 2. Load the relevant checks

Resolve these paths relative to this skill. For full and publication reviews, read the first three references and the UI reference when applicable. For partial reviews, read the references that cover the affected behavior.

- [Compliance](references/compliance.md): EGO rules, security, privacy, and packaging.
- [Lifecycle](references/lifecycle.md): Ownership, cancellation, and responsiveness.
- [Compatibility](references/compatibility.md): GJS, process boundaries, and supported Shell versions.
- [UI](references/ui.md): Shell UI, preferences, notifications, and accessibility.

Treat checklists as investigation prompts, not official rules.

## 3. Verify the evidence

Before citing an official requirement or recommendation, retrieve the current official text. Check its wording, scope, and exceptions. Link to the relevant section. Do not rely on memory or infer a prohibition from an example.

If a source is unavailable, record the gap. Report an independent engineering defect only if the code or runtime evidence establishes it. Do not reclassify an unverified policy claim as a defect.

Inspect project validation commands before running them. Run relevant read-only checks when permitted. Use temporary output for generated files. Do not modify tracked files or overwrite existing artifacts. Do not install dependencies or extensions, change user settings, access real credentials, or control GNOME Shell without explicit permission.

When runtime testing is permitted, prioritize activation cycles, preferences changes, network failures, and relevant lock/unlock or suspend/resume transitions. Check journal errors without exposing sensitive data. Record the versions actually tested.

## 4. Challenge each candidate finding

1. Trace the trigger, callers, ownership, and cleanup to the observable impact.
2. Look for safeguards, framework guarantees, and rule exceptions that disprove the claim.
3. Establish a realistic failure scenario or an applicable official rule. Identify affected versions.
4. Check that the smallest proposed fix addresses the cause without unnecessary complexity.
5. Merge duplicate causes. Discard style preferences, speculative optimizations, and unsupported claims.

Move material unanswered questions to Verification. Specify the check that would resolve each one. Do not count them as findings.

## 5. Classify findings independently

**Severity** describes impact, not submission status. Consider frequency and scope.

- **Critical**: Severe exposure, data loss, or Shell instability.
- **High**: Broken core behavior, a substantial leak, or a major compatibility failure.
- **Medium**: Limited functional failure or significant reliability, performance, maintenance, or UX impact.
- **Low**: Minor defect with a concrete impact.

**Basis**: Mandatory (verified official requirement), Recommended (verified official guidance), or Engineering (demonstrable defect).

**Evidence**: Reproduced (observed during execution) or Confirmed (established by inspection). Never describe static evidence as a runtime observation.

Mark a **submission blocker** separately when an applicable mandatory submission rule is violated. A low-severity packaging defect can block submission. A recommendation alone cannot.

## 6. Report the result

### Assessment

State the scope, main conclusion, and counts by severity. Identify submission blockers. For full and publication reviews only, distinguish source and archive status. Select the first matching overall verdict:

1. **Not ready**: A confirmed submission blocker or serious correctness defect exists.
2. **Cannot determine**: The candidate ZIP was not inspected, applicable mandatory rules could not be verified, or another material gap prevents assessment.
3. **Needs changes**: No known blocker, but confirmed issues warrant correction before submission.
4. **Ready**: The required scope is complete. No blockers, material gaps, or necessary changes remain.

Do not guarantee EGO approval.

### Findings

Sort by severity, highest first. Use this format:

```text
[Severity] Actionable title
path:line or ZIP entry | Basis | Evidence | Submission blocker (if applicable)
Trigger and impact. Minimal fix. Relevant rule or API link when applicable.
```

Use a precise artifact reference for missing files. Never invent locations. If there are no confirmed findings, say so. Add positive observations or a fix order only when they help the developer decide what to do.

### Verification

List inspected paths, archive identity, checks and results, skipped checks and reasons, and remaining manual tests. Distinguish tested versions from versions assessed by inspection.
