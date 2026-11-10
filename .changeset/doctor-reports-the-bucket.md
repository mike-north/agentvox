---
"agentvox": patch
---

`vox doctor` (and the MCP `doctor` tool) now always report the phone link's bucket when remote links are on: whether it keeps object versions (enabled, suspended or never enabled) and whether the lifecycle rules from the setup page are applied, naming any that are missing. It only reads. If the bridge's AWS policy cannot read a setting, `doctor` says so and names the permission (`s3:GetBucketVersioning`, `s3:GetLifecycleConfiguration`); add the second to the policy on the setup page. Nothing changes in a call.
