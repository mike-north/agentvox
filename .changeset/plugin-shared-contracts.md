---
"@agtvox/plugin": patch
---

The plugin now checks the bridge's answers with the bridge's own schemas, so the two can no longer disagree about whether a reply was spoken. A malformed answer to a request claim is discarded instead of being submitted. Reply tokens are also masked when they are URL-encoded or cut off.
