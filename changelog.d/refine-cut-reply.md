### Fixed

- **`hippo refine` keeps your text when your own model cuts its reply.** With `HIPPO_LLM_BASE_URL` set to your own model, a reply cut at the token limit replaced the memory with half a sentence. Hippo now keeps the old text and says that the reply was cut.
