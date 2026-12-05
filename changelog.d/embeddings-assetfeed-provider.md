### Added

- **`assetfeed` embeddings provider.** Set `embeddings.provider` to `assetfeed` and export `ASSETFEED_API_KEY` to embed through the AssetFeed embeddings API (`assetfeed/assetfeed-embed-v1`, default base URL `https://api.assetfeed.com/api/v1/models`). Queries are sent with `input_type: query` and stored text with `input_type: document`. The API takes at most 64 inputs per request, so `embeddings.batchSize` is capped at 64 for this provider. The key is also scrubbed from support bundles and test environments. Model page: https://assetfeed.com/models/embeddings.
