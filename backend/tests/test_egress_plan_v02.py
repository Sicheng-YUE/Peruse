"""M7 audit M-1: GET /egress must describe exactly what POST /cards then sends."""

import json

from test_cards import ack, activate_profile, enable, post_cards, service  # noqa: F401

QWEN = {"provider": "qwen", "variant": "sg", "model": "qwen-plus"}


def plan(client, paper, query):
    response = client.get(paper + "/egress?" + query)
    assert response.status_code == 200, response.text
    return response.json()


def kinds(item):
    return [send["what"] for send in item["sends"]]


def new_calls(upstream, start):
    return upstream.calls[start:]


def profile_calls(calls):
    return [call for call in calls if "Profile summary" in call["messages"][-1]["content"]]


def test_relevance_plan_is_not_a_cache_hit_before_generation(service):
    client, worker, upstream, paper, _adapter, _version = service
    enable(client)
    activate_profile(client, "脑影像方向")
    ack(client, ("paper", "profile"))
    before = plan(client, paper, "use=relevance")
    assert before["will_hit_cache"] is False
    assert kinds(before) == ["paper_full", "profile_summary"]
    start = len(upstream.calls)
    assert post_cards(client, paper, {"cards": ["relevance"]}).status_code == 202
    assert worker.run_one()
    calls = new_calls(upstream, start)
    assert len(calls) == 1 and len(profile_calls(calls)) == 1  # the plan said it would send
    after = plan(client, paper, "use=relevance")
    assert after["will_hit_cache"] is True and after["sends"] == []
    start = len(upstream.calls)
    assert post_cards(client, paper, {"cards": ["relevance"]}).status_code == 200
    assert len(upstream.calls) == start  # ... and now it really sends nothing


def test_default_batch_plan_includes_profile_relevance_and_its_scope(service):
    client, worker, upstream, paper, _adapter, _version = service
    enable(client)
    activate_profile(client, "脑影像方向")
    ack(client, ("paper",))
    scoped = plan(client, paper, "use=cards")
    assert "profile_summary" in kinds(scoped)
    assert scoped["acknowledged"] is False
    assert client.post(paper + "/cards", json={}).status_code == 409  # as the plan said

    ack(client, ("paper", "profile"))
    full = plan(client, paper, "use=cards")
    assert full["acknowledged"] is True and full["will_hit_cache"] is False
    assert {"paper_full", "profile_summary", "cell_index", "figure_labels"} <= set(kinds(full))
    start = len(upstream.calls)
    assert post_cards(client, paper, {}).status_code == 202
    assert worker.run_one()
    calls = new_calls(upstream, start)
    assert len(calls) == 6 and len(profile_calls(calls)) == 1
    assert plan(client, paper, "use=cards")["will_hit_cache"] is True

    # Switching profile leaves only relevance to send, and the plan says so.
    created = client.post("/api/profiles", json={
        "name": "另一个方向", "interest_topics": [{"value": "machine translation"}]})
    assert client.put("/api/profiles/active", json={"profile_id": created.json()["id"]}).status_code == 200
    switched = plan(client, paper, "use=cards")
    assert switched["will_hit_cache"] is False
    assert kinds(switched)[:2] == ["paper_full", "profile_summary"]
    assert "cell_index" not in kinds(switched) and "figure_labels" not in kinds(switched)
    start = len(upstream.calls)
    assert post_cards(client, paper, {}).status_code == 202
    assert worker.run_one()
    calls = new_calls(upstream, start)
    assert len(calls) == 1 and len(profile_calls(calls)) == 1


def test_relevance_destination_follows_models_by_use(service):
    client, worker, upstream, paper, _adapter, _version = service
    enable(client)
    enable(client, "qwen", "sg")
    activate_profile(client, "脑影像方向")
    ack(client, ("paper", "profile"))  # deepseek only
    assert client.put("/api/settings", json={"models_by_use": {"relevance": QWEN}}).status_code == 200

    rel = plan(client, paper, "use=relevance")
    via_cards = plan(client, paper, "use=cards&card=relevance")
    for item in (rel, via_cards):
        assert item["destination"]["provider"] == "qwen" and item["model"] == "qwen-plus"
        assert item["acknowledged"] is False
    assert client.post(paper + "/cards", json={"cards": ["relevance"]}).status_code == 409

    default = plan(client, paper, "use=cards")
    assert default["destination"]["provider"] == "deepseek"
    assert [item["destination"]["provider"] for item in default["also"]] == ["qwen"]
    assert default["acknowledged"] is False  # qwen is not acknowledged yet

    ack(client, ("paper", "profile"), provider="qwen", variant="sg")
    default = plan(client, paper, "use=cards")
    assert default["acknowledged"] is True
    start = len(upstream.calls)
    assert post_cards(client, paper, {}).status_code == 202
    assert worker.run_one()
    models = sorted(call["model"] for call in new_calls(upstream, start))
    assert models.count("qwen-plus") == 1 and len(models) == 6
    assert plan(client, paper, "use=cards")["will_hit_cache"] is True


def test_plan_without_profile_sends_no_relevance(service):
    client, worker, upstream, paper, _adapter, _version = service
    enable(client)
    ack(client, ("paper",))
    default = plan(client, paper, "use=cards")
    assert "profile_summary" not in kinds(default) and default["acknowledged"] is True
    relevance = plan(client, paper, "use=relevance")
    assert relevance["will_hit_cache"] is True and relevance["sends"] == []  # pure computation
    explicit = client.get(paper + "/egress?use=cards&card=relevance")
    assert explicit.status_code == 409 and explicit.json()["error"]["code"] == "PROFILE_REQUIRED"
