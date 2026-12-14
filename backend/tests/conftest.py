import os

import pytest


@pytest.fixture(autouse=True)
def isolated_provider_environment(monkeypatch, tmp_path):
    for key in tuple(os.environ):
        if key.startswith(("PERUSE_DEFAULT_", "PERUSE_CUSTOM_", "PERUSE_OLLAMA_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("PERUSE_SECRETS_FILE", str(tmp_path / "isolated-secrets.env"))
    monkeypatch.setenv("PERUSE_SECRET_WRITE", "true")


def acknowledge_mock_destinations(client):
    """Explicitly grant both scopes for mock-only integration fixtures."""
    for provider, variants in {'deepseek': ('default',), 'qwen': ('cn', 'sg', 'us'), 'kimi': ('cn', 'ai'), 'custom': ('default',), 'ollama': ('default',)}.items():
        for variant in variants:
            response = client.put('/api/settings/egress-ack', json={'provider': provider, 'variant': variant, 'scopes': ['paper', 'profile']})
            assert response.status_code == 200, response.text
