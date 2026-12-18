from pathlib import Path


def load_security_rules() -> str:
    """Load security rules which should be included in every LLM prompt."""
    return (Path(__file__).parent / "prompts" / "security_rules.md").read_text(
        encoding="utf-8"
    )
