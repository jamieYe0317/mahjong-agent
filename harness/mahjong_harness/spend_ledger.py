"""One spending limit for a day, shared by every LLM seat of a hosted demo.

`DailyBudget` (`room_seat.py`) writes down what a process spent after each
hand. That is too late for a public demo: the server stops a seat in the
middle of a hand when a visitor leaves, and several tables play at once. Here
the money for a call is added to a shared file before the call starts, and the
unused part is taken off again when the call is over. So the seats together
cannot start a call that the day cannot pay, and a process that is killed
leaves its last reservation behind instead of forgetting it.

When the seat may not call the model any more (the day's or the hand's money
is used up, or the calls keep failing), `DemoSeat` ends the process. The game
server then lets a rule-based bot play the seat (`game/lib/demo.js`), which
also reads the day's total from the same file.

The file is `spend-<day>.json` in the ledger's folder, with the day in UTC. It
holds one number and nothing about anybody. `fcntl` makes this work on Linux
and macOS only.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from mahjong_harness.arena import ArenaError
from mahjong_harness.llm import LLMError
from mahjong_harness.room_seat import RoomSeat
from mahjong_harness.run_control import RunControl


class LLMResting(ArenaError):
    """This seat may not call the model any more; somebody else should play it."""


class SpendLedger:
    """The dollars spent and set aside today, in a file that processes share."""

    def __init__(
        self,
        folder: Path,
        limit_usd: float,
        today: Callable[[], str] = lambda: datetime.now(UTC).date().isoformat(),
    ) -> None:
        if limit_usd <= 0:
            raise ValueError("the daily budget must be above 0")
        self.folder = folder
        self.limit_usd = limit_usd
        self.today = today
        folder.mkdir(parents=True, exist_ok=True)

    def _path(self) -> Path:
        return self.folder / f"spend-{self.today()}.json"

    @contextmanager
    def _locked(self) -> Iterator[None]:
        with open(self.folder / "spend.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def total(self) -> float:
        """Return today's dollars. A file that cannot be read counts as used up."""
        try:
            return float(json.loads(self._path().read_text())["usd"])
        except FileNotFoundError:
            return 0.0
        except (OSError, ValueError, KeyError, TypeError):
            return float("inf")

    def _write(self, usd: float) -> None:
        path = self._path()
        fresh = path.with_suffix(".tmp")
        fresh.write_text(json.dumps({"usd": round(max(0.0, usd), 6)}))
        # Readers see the old number or the new one, never half a file.
        os.replace(fresh, path)

    def take(self, usd: float) -> bool:
        """Add `usd` to today's total if the limit allows it."""
        with self._locked():
            total = self.total()
            if total + usd > self.limit_usd:
                return False
            self._write(total + usd)
            return True

    def correct(self, usd: float) -> None:
        """Add the difference between a call's real cost and its reservation."""
        with self._locked():
            total = self.total()
            if total != float("inf"):
                self._write(total + usd)


class LedgerRunControl(RunControl):
    """A `RunControl` whose calls must also fit into the shared day."""

    def __init__(
        self, game_budget_usd: float, batch_budget_usd: float, ledger: SpendLedger
    ) -> None:
        super().__init__(game_budget_usd, batch_budget_usd)
        self.ledger = ledger

    @property
    def llm_allowed(self) -> bool:
        return (
            super().llm_allowed
            and self.ledger.total() + self.one_call <= self.ledger.limit_usd
        )

    def reserve(self, amount: float) -> None:
        super().reserve(amount)
        if not self.ledger.take(amount):
            self._reserved = max(0.0, self._reserved - amount)
            raise LLMError("the daily budget of the demo is used up")

    def settle(
        self, reserved: float, spent: float, input_tokens: int, output_tokens: int
    ) -> None:
        super().settle(reserved, spent, input_tokens, output_tokens)
        # A call without an answer may still be on the bill: keep the money
        # that was set aside for it.
        if input_tokens or output_tokens:
            self.ledger.correct(spent - reserved)

    def stop(self, reason: str) -> None:
        # The API's message about a wrong key repeats parts of the key.
        super().stop(re.sub(r"sk-\S+", "[key]", reason))


class DemoSeat(RoomSeat):
    """A `RoomSeat` that gives up its seat when it may not call the model."""

    def before_state(self, state: dict[str, Any]) -> None:
        super().before_state(state)
        if self.control and not self.control.llm_allowed:
            raise LLMResting(self.control.stopped or "the budget is used up")

    def after_hand(self, room: dict[str, Any] | None) -> None:
        super().after_hand(room)
        if self.control:
            # `GAME_BUDGET_USD` counts for each hand.
            self.control.start_game()
