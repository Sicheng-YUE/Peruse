"""Conservative prompt sizing for providers that do not expose a tokenizer."""

# A compatible endpoint does not report its tokenizer. Two UTF-8 bytes per
# token is a conservative upper bound for CJK text (about two tokens per three
# characters) and overestimates Latin text, so prompts stay below the real
# context window instead of relying on a character or byte count matching one.
BYTES_PER_TOKEN = 2


def estimate_tokens(text: str) -> int:
    """Estimate prompt tokens from UTF-8 length, rounding up."""
    return (len(text.encode("utf-8")) + BYTES_PER_TOKEN - 1) // BYTES_PER_TOKEN


def output_token_budget(context_window: int, limit: int) -> int:
    """Reserve at least a quarter of the context for output, bounded by limit."""
    return min(limit, max(256, context_window // 4))
