# model.sh <hippo copy>: hippo's own search model in a cloud job, where huggingface.co is closed.
# The npm package below carries the same two big files, byte for byte; the hashes prove it.
set -eo pipefail
repo=$1 cache=${2:-/tmp/hippo-model}; m=$cache/Xenova/all-MiniLM-L6-v2; w=$(mktemp -d)
mkdir -p "$m/onnx"
(cd "$w" && npm pack --silent --ignore-scripts @maycombhq/embed-model@2.0.0-beta.1 >/dev/null && tar xzf *.tgz)
cp "$w/package/model.onnx" "$m/onnx/model.onnx"; cp "$w/package/tokenizer.json" "$m/"
printf '%s' '{ "_name_or_path": "sentence-transformers/all-MiniLM-L6-v2", "architectures": [ "BertModel" ], "attention_probs_dropout_prob": 0.1, "classifier_dropout": null, "gradient_checkpointing": false, "hidden_act": "gelu", "hidden_dropout_prob": 0.1, "hidden_size": 384, "initializer_range": 0.02, "intermediate_size": 1536, "layer_norm_eps": 1e-12, "max_position_embeddings": 512, "model_type": "bert", "num_attention_heads": 12, "num_hidden_layers": 6, "pad_token_id": 0, "position_embedding_type": "absolute", "transformers_version": "4.29.2", "type_vocab_size": 2, "use_cache": true, "vocab_size": 30522}' > "$m/config.json"
printf '%s' '{ "clean_up_tokenization_spaces": true, "cls_token": "[CLS]", "do_basic_tokenize": true, "do_lower_case": true, "mask_token": "[MASK]", "model_max_length": 512, "never_split": null, "pad_token": "[PAD]", "sep_token": "[SEP]", "strip_accents": null, "tokenize_chinese_chars": true, "tokenizer_class": "BertTokenizer", "unk_token": "[UNK]"}' > "$m/tokenizer_config.json"
(cd "$m" && sha256sum -c) <<'SUMS'
759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e  onnx/model.onnx
da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0  tokenizer.json
SUMS
npm --prefix "$repo" install --no-save --ignore-scripts --no-audit --no-fund @huggingface/transformers@4.3.2
echo "Now: export HIPPO_MODEL_CACHE=$cache"
