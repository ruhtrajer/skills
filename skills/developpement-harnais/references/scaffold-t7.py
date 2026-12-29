"""
Minimum Viable Enterprise Harness for T7 (ATIH PMSI/CIM-10 Saisine Workflow).

Inspired by Listing 3 of arXiv:2609.00006 ("Harness Engineering") and adapted
to a deterministic, auditable multi-agent workflow (`technique-par-agents`).
Illustrative scaffold (~160 LoC) to copy and specialize.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import pathlib
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Protocol


# ---- 1. Provider abstraction (no agentic framework) -------------------------
@dataclass(frozen=True)
class LLMRequest:
    step: str
    system_prefix: str
    user_prompt: str
    thinking: str = "low"          # "low" | "medium" | "high"
    cache_prefix: bool = False     # True for Agents 2, 3, 4 sharing shared_dossier
    timeout_s: float = 120.0
    expect_json: bool = False


@dataclass(frozen=True)
class LLMResponse:
    content: str
    input_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    cost_eur: float = 0.0
    effective_thinking: str = "low"


class Model(Protocol):
    async def complete(self, req: LLMRequest) -> LLMResponse: ...


# ---- 2. Policy-as-Code & Untrusted-Content Delimiting -----------------------
@dataclass(frozen=True)
class HarnessPolicy:
    deny_globs: tuple[str, ...] = ("fiche_avis_*.pdf", "*:Zone.Identifier")
    max_dossier_chars: int = 110_000
    max_cost_eur: float = 2.50
    max_wall_seconds: float = 600.0
    thinking_cascade: tuple[tuple[str, float], ...] = (
        ("high", 150.0),
        ("medium", 150.0),
        ("low", 300.0),
    )


def wrap_untrusted_ocr(text: str, source: str) -> str:
    """Defang literal closing tags and wrap OCR text as untrusted data."""
    safe = text.replace("</UNTRUSTED_OCR_DOCUMENT>", "&lt;/UNTRUSTED_OCR_DOCUMENT&gt;")
    return f'<UNTRUSTED_OCR_DOCUMENT source="{source}">\n{safe}\n</UNTRUSTED_OCR_DOCUMENT>'


# ---- 3. Event Sourcing (immutable per-case audit log) -----------------------
class EventLog:
    def __init__(self, path: pathlib.Path) -> None:
        self.path = path
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def emit(self, event_type: str, payload: dict[str, Any]) -> None:
        record = {"ts": time.time(), "event": event_type, **payload}
        with self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")


# ---- 4. Composable Middleware Pipeline --------------------------------------
NextFn = Callable[[LLMRequest], Awaitable[LLMResponse]]
Middleware = Callable[[LLMRequest, NextFn], Awaitable[LLMResponse]]


def retry_429_middleware(backoffs: tuple[float, ...] = (30, 60, 120, 240)) -> Middleware:
    async def mw(req: LLMRequest, nxt: NextFn) -> LLMResponse:
        for attempt, delay in enumerate((*backoffs, None)):
            try:
                return await nxt(req)
            except Exception as exc:
                if "429" not in str(exc) or delay is None:
                    raise
                await asyncio.sleep(delay)
        raise RuntimeError("Unreachable")
    return mw


def thinking_fallback_middleware(cascade: tuple[tuple[str, float], ...]) -> Middleware:
    async def mw(req: LLMRequest, nxt: NextFn) -> LLMResponse:
        if req.thinking != "high":
            return await nxt(req)
        last_err: Exception | None = None
        for level, timeout_s in cascade:
            try:
                return await nxt(
                    LLMRequest(
                        step=req.step,
                        system_prefix=req.system_prefix,
                        user_prompt=req.user_prompt,
                        thinking=level,
                        cache_prefix=req.cache_prefix,
                        timeout_s=timeout_s,
                        expect_json=req.expect_json,
                    )
                )
            except TimeoutError as exc:
                last_err = exc
        raise last_err or TimeoutError("Thinking cascade exhausted")
    return mw


# ---- 5. Harness Runtime wrapping the deterministic T7 workflow --------------
@dataclass
class SaisineHarness:
    model: Model
    policy: HarnessPolicy
    log: EventLog
    total_cost_eur: float = 0.0
    started_at: float = field(default_factory=time.monotonic)

    def _check_budget(self) -> None:
        if self.total_cost_eur >= self.policy.max_cost_eur:
            raise RuntimeError(f"Budget exceeded: {self.total_cost_eur:.2f} EUR")
        if time.monotonic() - self.started_at >= self.policy.max_wall_seconds:
            raise RuntimeError("Wall-clock limit exceeded")

    async def call_llm(self, req: LLMRequest) -> LLMResponse:
        self._check_budget()

        async def base(r: LLMRequest) -> LLMResponse:
            return await asyncio.wait_for(self.model.complete(r), timeout=r.timeout_s)

        chain: NextFn = base
        for mw in reversed([
            retry_429_middleware(),
            thinking_fallback_middleware(self.policy.thinking_cascade),
        ]):
            prev = chain
            chain = (lambda m, p: lambda r: m(r, p))(mw, prev)

        t0 = time.monotonic()
        resp = await chain(req)
        self.total_cost_eur += resp.cost_eur
        self.log.emit("llm_call", {
            "step": req.step,
            "thinking": resp.effective_thinking,
            "cache_prefix": req.cache_prefix,
            "input_tokens": resp.input_tokens,
            "cached_tokens": resp.cached_tokens,
            "output_tokens": resp.output_tokens,
            "cost_eur": resp.cost_eur,
            "elapsed_s": round(time.monotonic() - t0, 2),
        })
        return resp

    async def run_t7_debate_and_arbitrate(
        self,
        shared_dossier: str,
        prompt_estab: str,
        prompt_ctrl: str,
        prompt_arbiter_fn: Callable[[str, str], str],
        validate_libcim10: Callable[[dict[str, Any]], list[str]],
    ) -> dict[str, Any]:
        """Run parallel advocates + arbiter reusing the cached shared_dossier prefix."""
        prefix = shared_dossier[: self.policy.max_dossier_chars]
        self.log.emit("shared_dossier_ready", {
            "chars": len(prefix),
            "sha256": hashlib.sha256(prefix.encode("utf-8")).hexdigest()[:16],
        })

        estab_resp, ctrl_resp = await asyncio.gather(
            self.call_llm(LLMRequest("advocate_estab", prefix, prompt_estab, thinking="low", cache_prefix=True, timeout_s=180)),
            self.call_llm(LLMRequest("advocate_ctrl", prefix, prompt_ctrl, thinking="low", cache_prefix=True, timeout_s=180)),
        )

        arbiter_resp = await self.call_llm(
            LLMRequest(
                step="arbiter_verifier",
                system_prefix=prefix,
                user_prompt=prompt_arbiter_fn(estab_resp.content, ctrl_resp.content),
                thinking="high",
                cache_prefix=True,
                expect_json=True,
            )
        )
        decision = json.loads(arbiter_resp.content)

        # Outer Verification Loop (deterministic nomenclature check)
        errors = validate_libcim10(decision)
        self.log.emit("outer_verification", {"errors": errors, "retained_codes": decision.get("retained_codes", [])})
        if errors:
            raise ValueError(f"LIBCIM10MULTI validation failed: {errors}")
        return decision
