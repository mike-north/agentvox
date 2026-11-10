---
"agentvox": minor
---

A phone link now loads the exact copy of the phone page that was uploaded for it, when the bucket keeps object versions. Before, anyone who could write to the bucket could replace the page after the link was minted and take the call when you opened it. To get this, turn on versioning for the bucket once (`aws s3api put-bucket-versioning --bucket <bucket> --versioning-configuration Status=Enabled`), add `s3:GetObjectVersion` on `calls/*` and `s3:GetBucketVersioning` on the bucket to the bridge's policy, and apply the setup page's `lifecycle.json`, which expires older versions after a day.

Nothing changes for a bucket that does not keep versions: phone links work as before, unpinned, and nothing is added to the link or the call. `vox doctor` (and the MCP `doctor` tool) now say in one line when the bucket does not keep versions, and where the fix is. If the policy lacks `s3:GetBucketVersioning`, `doctor` says it could not read the setting.

A phone link on a versioned bucket needs `s3:GetObjectVersion` in the bridge's policy, or the page fails to load with an access-denied error; `doctor` needs `s3:GetBucketVersioning` to read the setting.
