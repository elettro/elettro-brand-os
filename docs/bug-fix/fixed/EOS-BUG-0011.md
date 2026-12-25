# EOS-BUG-0011 - Pinterest carousels fail when their images have different shapes

Status: Fixed
Severity: Medium
Area: Publishing
Environment: DEV
Date reported: 2026-12-25 (first noticed 2026-12-10)
Date fixed: 2026-12-25 (code; not live until the pinterest Lambda is uploaded)
Date verified:
Reported by: Dean

## Symptom

A multi-photo Pin fails with "Pinterest POST /pins failed: Images must have the same width/height ratios."

## Affected examples

The last two multi-photo Pins of Neckermann Strom, the latest on Thu 2026-12-24, 1:02 PM. Any brand can hit it.

## Root cause

Pinterest requires one width/height ratio across a carousel. The planner groups images by product or slide set, and
`pinterest:carousel` has no aspect rule, so a 4:5 photo can sit next to a square one. The worker sent the files as they were.

## Fix

Before posting, the worker compares the slides' real pixel sizes. If they differ, all are redrawn to the shape most of them
share: nearly equal shapes are trimmed, others keep the whole picture on a blurred background. The result goes up as
`multiple_image_base64`; carousels that already match still go up as Dropbox links. The planner is unchanged.

## Files changed

- `services/pinterest-lambda/carousel-images.mjs`
- `services/pinterest-lambda/index.mjs`
- `services/pinterest-lambda/package.json`
- `.github/workflows/build-pinterest-lambda.yml`
- `tests/pinterest-worker.test.mjs`

## Commits / PRs

- PR from branch `fix/pinterest-matching-shapes`

## Verification

Unit tests with real images. Not verified live: needs the Lambda upload and one mixed-shape carousel published.
