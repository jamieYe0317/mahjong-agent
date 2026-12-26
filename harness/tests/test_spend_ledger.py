"""The spending limit that the LLM seats of a hosted demo share."""

from __future__ import annotations

import asyncio
import json
import multiprocessing
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("fcntl")

from mahjong_harness.llm import LLMError, LLMReply
from mahjong_harness.run_control import MeteredClient
from mahjong_harness.spend_ledger import (
    DemoSeat,
    LedgerRunControl,
    LLMResting,
    SpendLedger,
)

DAY = "2026-12-25"


def ledger(folder: Path, limit: float = 1.0, day: str = DAY) -> SpendLedger:
    return SpendLedger(folder, limit, today=lambda: day)


class _Client:
    """A stand-in for the OpenAI client: one fixed answer, or no answer."""

    def __init__(self, fails: bool = False) -> None:
        self.fails = fails
        self.during: list[float] = []
        self.book: SpendLedger | None = None

    async def complete(self, *_: Any) -> LLMReply:
        if self.book:
            self.during.append(self.book.total())
        if self.fails:
            raise LLMError("no answer within 8.0 s")
        return LLMReply("{}", 5.0, input_tokens=1000, output_tokens=100)


class _NoHarness:
    counts: dict[str, int] = {}


def test_a_call_is_on_the_books_before_it_starts(tmp_path: Path):
    book = ledger(tmp_path)
    control = LedgerRunControl(1.0, 20.0, book)
    client = _Client()
    client.book = book
    # One dollar per million tokens: 3000 + 1000 are set aside for a call.
    meter = MeteredClient(client, control, 1.0, 1.0)
    asyncio.run(meter.complete("s", "u", 1.0))
    assert client.during == [pytest.approx(0.004)]
    assert book.total() == pytest.approx(0.0011)
    # A call without an answer may be on the bill: its money stays set aside.
    client.fails = True
    with pytest.raises(LLMError):
        asyncio.run(meter.complete("s", "u", 1.0))
    assert book.total() == pytest.approx(0.0051)


def test_the_day_is_shared_and_no_call_starts_that_it_cannot_pay(tmp_path: Path):
    # Another table's seat has spent almost everything.
    assert ledger(tmp_path, 0.1).take(0.097)
    book = ledger(tmp_path, 0.1)
    control = LedgerRunControl(1.0, 20.0, book)
    client = _Client()
    client.book = book
    meter = MeteredClient(client, control, 1.0, 1.0)
    assert not control.llm_allowed
    with pytest.raises(LLMError, match="daily budget"):
        asyncio.run(meter.complete("s", "u", 1.0))
    assert client.during == [] and book.total() == pytest.approx(0.097)
    # The next day has its own file.
    assert ledger(tmp_path, 0.1, day="2026-12-26").total() == 0.0


def test_a_broken_file_counts_as_used_up(tmp_path: Path):
    (tmp_path / f"spend-{DAY}.json").write_text("{")
    book = ledger(tmp_path)
    assert not book.take(0.001)
    assert not LedgerRunControl(1.0, 20.0, book).llm_allowed


def _spend(folder: str) -> None:
    book = ledger(Path(folder))
    for _ in range(50):
        book.take(0.01)


def test_processes_do_not_lose_each_others_entries(tmp_path: Path):
    context = multiprocessing.get_context("spawn")
    workers = [context.Process(target=_spend, args=(str(tmp_path),)) for _ in range(3)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(60)
        assert worker.exitcode == 0
    # 150 entries of one cent against a limit of one dollar.
    total = json.loads((tmp_path / f"spend-{DAY}.json").read_text())["usd"]
    assert total == pytest.approx(1.0, abs=0.0101) and total <= 1.0


def test_a_seat_that_may_not_spend_gives_up_its_place(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
):
    control = LedgerRunControl(0.05, 20.0, ledger(tmp_path))
    seat = DemoSeat(
        _NoHarness(),  # type: ignore[arg-type]
        "Agent-1",
        room_id=1234,
        control=control,
    )
    state = {"type": "state", "room": {"id": 1234, "ai": {}, "game": None}}
    seat.before_state(state)
    # The money of one hand counts from zero in the next hand.
    control.game_spent = 0.06
    seat.after_hand(None)
    seat.before_state(state)
    control.game_spent = 0.06
    with pytest.raises(LLMResting):
        seat.before_state(state)
    # The operator's log never shows a part of the key.
    control.stop("API call failed: Incorrect API key provided: sk-abc***xyz.")
    assert "sk-" not in capsys.readouterr().err
