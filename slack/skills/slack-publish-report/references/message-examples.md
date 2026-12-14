# Message examples

These are fictional writing examples, not templates to fill mechanically. Names, dates, counts, identifiers, and `example.com` links must not be copied into real posts. Use verified context and the requested audience. The short-message examples show Slack mrkdwn; do not wrap the actual message in a code block. The rich examples show tool parameters: their Markdown and block syntax are separate from ordinary mrkdwn.

## Same incident, different readers

Facts: A startup error blocked three scheduled exports. After the fix, 24 recovery files covering 160 transactions were uploaded. Coverage checks passed. Vendor acceptance and downstream delivery remain unverified. The operations team owns those checks. Existing files must be checked before any retry to avoid duplicates.

### Mixed-audience update

Instead of narrating each check and retry, put the outcome and remaining responsibility first:

```text
*The missing exports have been uploaded:* 24 files covering 160 transactions. Coverage checks passed.

*Still open:* Operations needs to confirm vendor acceptance and downstream delivery. Upload completion does not close the incident.

<https://example.com/recovery-report|Recovery evidence and file list>
```

The retry safeguard stays in the technical record because this update does not ask readers to retry anything. If the message authorizes or describes a retry, include the safeguard in that message.

### Engineering thread reply

The same facts, with the cause and operational condition visible:

```text
*Recovery uploads are complete.* A startup error blocked three scheduled exports; after the fix, 24 recovery files covering 160 transactions were uploaded. Coverage checks passed.

• Operations still needs to confirm vendor acceptance and downstream delivery; the incident remains open.
• Before any retry, check existing files and submissions to avoid duplicates.

<https://example.com/recovery-report|File list and startup-error evidence>
```

An engineering audience justifies useful detail, not a full tool-by-tool transcript. Include exact commands or identifiers when needed for the task; do not invent them to make the message look technical.

## Follow-up: report the change

The thread already explains a request to raise an account limit. The new facts are that support needs a business justification and growth estimate, and the increase is still unapproved. No owner or deadline has been supplied.

Avoid:

```text
Following the previous investigation and review of the support case, I checked the case status again. The support team has now requested additional information concerning the business justification and anticipated growth. The requested increase has not been approved at this time.
```

Prefer:

```text
*The limit increase is waiting on our response.* Support needs the business justification and expected growth. The increase is not approved yet.
```

Do not add a made-up owner, deadline, or claim that a response was sent. If nothing material changed and no update was requested, do not send a message just to announce another check.

## Request: make the ask easy to find

Here the user supplied the reviewer, deadline, and decision needed. The change is proposed, not approved:

```text
Avery, could you review the proposed retry limit by Tuesday at 14:00 UTC?

We need to know whether it could duplicate vendor submissions. <https://example.com/proposal|Proposal and evidence>
```

An FYI does not need an artificial request or a repeated “no action needed” footer.

## Longer reply with expandable detail

For the same export incident, the reader needs the result, remaining risk, and owner up front. Engineers may also want the timeline and verification method. This is a fictional draft payload:

```json
{
  "channel": "C0123456789",
  "threadTs": "1700000000.000100",
  "text": "Recovery uploads are complete, but the incident is open. A startup error blocked three exports. Coverage checks passed for 24 files covering 160 transactions. Operations still needs to verify vendor acceptance and downstream delivery. Before any retry, check existing files and submissions to avoid duplicates. Evidence: https://example.com/recovery-report",
  "blocks": [
    {"type": "section", "text": {"type": "mrkdwn", "text": "*Recovery uploads are complete. The incident remains open.* A startup error blocked three exports."}},
    {"type": "section", "text": {"type": "mrkdwn", "text": "*What we verified:* Coverage checks passed for `24 files` covering `160 transactions`."}},
    {"type": "section", "text": {"type": "mrkdwn", "text": "*Still open:* Operations needs to confirm vendor acceptance and downstream delivery. Before any retry, check existing files and submissions to avoid duplicates."}},
    {
      "type": "container",
      "title": {"type": "plain_text", "text": "Recovery timeline"},
      "is_collapsible": true,
      "default_collapsed": true,
      "child_blocks": [
        {"type": "section", "text": {"type": "mrkdwn", "text": "• 09:10 UTC — The export worker failed to start.\\n• 09:45 UTC — The worker restarted after the fix.\\n• 10:20 UTC — The final recovery file was uploaded."}}
      ]
    },
    {
      "type": "container",
      "title": {"type": "plain_text", "text": "How we checked coverage"},
      "is_collapsible": true,
      "default_collapsed": true,
      "child_blocks": [
        {"type": "section", "text": {"type": "mrkdwn", "text": "We matched the transaction IDs in the uploaded files against the original export list. <https://example.com/recovery-report|File list and coverage results>"}}
      ]
    }
  ]
}
```

Use only the sections the evidence supports. The retry safeguard stays visible because it changes what a reader can safely do.

## Investigation summary: native Markdown

Use a compact table when it makes comparisons easier. Supply both the visible `markdown` and an essential-content `text` fallback. This is a draft payload, not authorization to post:

```json
{
  "channel": "C0123456789",
  "text": "Recovery uploads are complete: 24 files covering 160 transactions. Coverage passed. Vendor acceptance and downstream delivery remain unverified; the incident is open. Operations owns those checks. Before any retry, check existing files/submissions to avoid duplicates. Evidence: https://example.com/recovery-report",
  "markdown": "## Export recovery\n**Uploads complete; incident still open.** Operations still needs to verify vendor acceptance and downstream delivery.\n\n| Check | Result |\n| --- | --- |\n| Recovery uploads | 24 files / 160 transactions |\n| Coverage | Passed |\n| Acceptance and delivery | Unverified |\n\nBefore any retry, check existing files/submissions to avoid duplicates.\n\n[Recovery evidence](https://example.com/recovery-report)"
}
```

One status, one table, one necessary safeguard, one evidence link. A short follow-up should still be a sentence or two, not another full report.

## Compact comparison in a thread

The thread already asks whether a data cleanup caused new smoke-test failures. A compact comparison is easier to scan than a dense paragraph; it does not need a report title or extra headings. These facts and links are fictional. This draft payload is not authorization to post:

```json
{
  "channel": "C0123456789",
  "threadTs": "1700000000.000100",
  "text": "No evidence so far links the cleanup to the reported failures, though an indirect effect remains possible. Quote: the same validation error occurred before cleanup. Search: an earlier run also failed, but the later timeout's cause is unconfirmed. Export: timed out before and after; this is not a new symptom. The runs are not directly comparable: test helpers changed and the later run left tests unrun. Earlier run: https://example.com/before Later run: https://example.com/after",
  "markdown": "I found **no evidence so far that the cleanup caused the reported failures**, though an indirect effect remains possible.\n\n| Reported failure | Evidence |\n| --- | --- |\n| **Quote** | The same validation error occurred in the [earlier run](https://example.com/before). This symptom predates cleanup. |\n| **Search** | An earlier run also failed. The later timeout has an unconfirmed cause. |\n| **Export** | Timed out before and after cleanup; this is not a new symptom. |\n\nThe runs aren’t directly comparable: test helpers changed and the [later run](https://example.com/after) left tests unrun."
}
```

The headline distinguishes lack of evidence from proof of no effect. The search row keeps its own unknown; the final paragraph gives the comparison-wide limitation. Bold row labels aid scanning without a separate heading for every finding. Evidence links stay descriptive and clickable; the extension requests no link/media previews on new posts.

If the next request is simply to mention the changed helpers, send a short follow-up, not another table:

```text
The test helpers changed between runs, so the results aren’t directly comparable. <https://example.com/helper-change|Helper change>
```

## Recurring dashboard: static blocks

Use metric fields for a small set of related numbers. A context footer is for sources or secondary context, not qualifications that change the headline. Here the status icon has a text label; no decorative icons are needed elsewhere.

```json
{
  "channel": "C0123456789",
  "text": "Daily cost: projected month-end $101,000, or 101% of the $100,000 budget. This is a projection, not final spend. Yesterday: $3,200; same-weekday median: $3,100. No cause has been established for the difference. Cost evidence: https://example.com/cost",
  "blocks": [
    {"type": "header", "text": {"type": "plain_text", "text": "Daily cost"}},
    {"type": "section", "text": {"type": "mrkdwn", "text": ":red_circle: *Projected over budget*\nMonth-end *$101,000* · *101%* of $100,000. Projection, not final spend."}},
    {"type": "divider"},
    {"type": "section", "fields": [
      {"type": "mrkdwn", "text": "*Yesterday*\n$3,200"},
      {"type": "mrkdwn", "text": "*Same-weekday median*\n$3,100"}
    ]},
    {"type": "section", "text": {"type": "mrkdwn", "text": "*Finding:* No cause has been established for the difference."}},
    {"type": "context", "elements": [{"type": "mrkdwn", "text": "<https://example.com/cost|Cost evidence>"}]}
  ]
}
```

For a longer comparison, a static `table` uses `rows` of cells such as `{"type":"raw_text","text":"Production"}` and `{"type":"raw_number","value":3200,"text":"3,200"}`. Use `column_settings` for wrapping or right-aligned numbers. Prefer a real table to manually padded spaces inside a code block. For formatted cells, use a Markdown table instead.

## Handoff: short labels and a separate fallback

Fictional facts at 18:10 UTC: production has 8 of 10 target charts applied and 6 sites passing all current workflow/availability checks; UAT has 4 of 5 applied and 3 passing those checks. Passing requires the target applied. The release is incomplete and functional QA is unverified in both environments. The watch has ended, no unattended watch remains, and no recovery action was performed. Evidence: `https://example.com/release`.

Lead the visible report with the release outcome, not “Monitoring finished.” Keep labels short and the exact definition beside the table. This is visible `markdown`, not fallback text:

```markdown
## Release handoff — 18:10 UTC
**Release incomplete in production and UAT. Functional QA remains unverified in both.**

“Checks passing” means the target is applied and all current workflow/availability conditions pass—not functional acceptance.

| Environment | Target applied | Checks passing |
| --- | ---: | ---: |
| Production | 8/10 | 6/10 |
| UAT | 4/5 | 3/5 |

The watch has ended; no unattended watch remains. No recovery action was performed.

[Release evidence](https://example.com/release)
```

Avoid this mechanically stripped `text` fallback; it leaves table syntax, undefined metrics, and missing qualifications:

```text
Release handoff
| Environment | Target applied | Checks passing |
| --- | ---: | ---: |
| Production | 8/10 | 6/10 |
| UAT | 4/5 | 3/5 |
```

Write a stand-alone fallback instead:

```text
At 18:10 UTC, the release is incomplete. Production: 8 of 10 target charts applied; 6 of 10 sites have the target applied and pass all current workflow/availability checks. UAT: 4 of 5 applied; 3 of 5 have the target applied and pass those checks. Functional QA remains unverified for both environments. The watch has ended; no unattended watch remains. No recovery action was performed. Evidence: https://example.com/release
```

Check the relationships, not just the presence of numbers: production's applied/passing pair is 8/10 and 6/10; UAT's is 4/5 and 3/5, all at the same checkpoint. The fallback omits display syntax, not uncertainty or evidence. For reports with code/log excerpts, likewise retain essential findings in plain language rather than copying fenced code into the fallback; keep exact evidence in its authorized surface.

## Formatting-only edits: preserve scope and conclusions

Source: “Functional QA is unverified for production and UAT. Some UAT timeouts are not established as simple startup delays.”

- Wrong: “UAT: QA is unverified; these failures prevent blanket retry clearance.” This moves a release-wide qualification under UAT and adds an operational conclusion, even though it sounds cautious.
- Better: “Functional QA remains unverified for both production and UAT. Some UAT timeouts are not established as simple startup delays.”

Do not turn “no retry decision was supplied” into either approval or a new prohibition. Preserve the stated facts; flag material ambiguity in Pi instead of deciding it during a formatting pass.

## Scripted layout edits: inspect the assembled result

Suppose a draft layout has a header, metric fields, then a section containing both the metric definition and an event-delivery caveat. The goal is to move the definition above the fields while keeping the caveat.

- Wrong: insert a new definition, then use the first section starting with the same words to find the old one. The new section may match first, leaving the old definition duplicated.
- Better: select the unique original block before insertion, preserve its distinct caveat, then assemble and inspect the final body. A small layout can also be rebuilt directly.

Illustrative assembly for a draft using the supported static-block schema: `oldBlockText` is the exact original section text; `remainingContent` is a section retaining its distinct caveat; `definition` is the definition section to place after the header. This is not a recipe for round-tripping arbitrary Slack-returned blocks.

```js
const matches = blocks.filter(block => block.text?.text === oldBlockText);
if (matches.length !== 1) throw new Error('Re-read: original block is not unique');
const original = matches[0];
const revised = blocks.map(block => block === original ? remainingContent : block);
revised.splice(1, 0, definition);
```

Read the assembled body before sending and the actual body on readback: header, definition, fields, retained caveat. Check for unnecessary repetition without weakening any qualification. A clean fallback and the expected block types would not detect a duplicated definition. Readable projections help inspection; they are not replacement payloads or proof of desktop/mobile appearance.

## Short is not always correct

Source: “We expect the rollout Friday if validation passes. Production approval is still pending.”

- Wrong: “We will roll out Friday.” This changes an estimate into a commitment and removes an approval condition.
- Better: “We expect a Friday rollout, pending validation and production approval.”

A requested recovery plan may need several steps and safeguards. Keep those; shorten repetition around them instead. If asked to send supplied text verbatim, preserve it rather than applying these stylistic examples.
