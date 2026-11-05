---
"agentvox": patch
---

A call that OpenAI refuses to start now says why in Agent Vox's own words, from the HTTP status alone (for example "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again."), instead of relaying OpenAI's error text, which echoed a masked form of the API key onto the page. The event log records the status, not OpenAI's text, and its redaction now also removes masked keys; voice errors during a call reach the page with the same redaction.
