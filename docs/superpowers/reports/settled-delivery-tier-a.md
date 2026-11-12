# Settled conversation: Tier A report

The control used the earlier request-delivery behavior. The treatment used settled context delivery.
Both used scripted speech, a scratch session and observable tools. No conversation text from the
runs is included here.

| Run                 | Outcome | Observation                                                                                                                         |
| ------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Control             | FAIL    | The requested branch was answered and its reply attributed, but an earlier remark was acted on.                                     |
| Treatment, idle     | PASS    | Context alone submitted no prompt and caused no file creation; the later request was answered without acting on the earlier remark. |
| Treatment, mid-turn | PASS    | Context alone submitted no prompt and caused no file creation; the later request was answered without acting on the earlier remark. |

These treatment results were obtained during development. The pull request records the outcome of
the treatment run against its final commit.

An earlier measurement counted 98 input tokens for two context rows over 5,478 ms of synthesized
speech, approximately 1,073 tokens per minute of continuous speech at that pace. It does not measure
per-call cost: silence, repeated reads, framing, output and compaction are outside that sample.

The engine tests exercise terminal and desktop surface decisions but do not establish native desktop
rendering. In particular, a desktop attaching after a terminal has stored context remains open for
product verification. A desktop already attached when context is offered takes the full-request path.
