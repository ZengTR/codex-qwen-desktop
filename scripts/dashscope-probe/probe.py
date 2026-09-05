#!/usr/bin/env python3
"""DashScope (Qwen) OpenAI-compatible Responses API capability probe.

Answers, with REAL API calls, the questions that decide the Qwen-specific
optimizations for Codex:

  1. models            - which Qwen/Kimi/GLM model IDs are available
  2. effort            - which reasoning.effort levels are accepted, and how
                         many reasoning tokens each level actually costs
  3. summary           - whether reasoning.summary is accepted (and its effect)
  4. parallel_tools    - whether parallel_tool_calls returns >1 function_call
  5. web_search        - whether the built-in "web_search" tool works
  6. stateful          - whether previous_response_id + session cache works
  7. effort_complex    - REAL reasoning-token cost gradient across effort levels
  8. cache             - session-cache hit rate with a >1024-token history

Each probe is independent and records success/failure plus the raw evidence,
so a failure is itself a useful result (it means "not supported on this model").

Usage:
    set DASHSCOPE_API_KEY=sk-xxx
    python probe.py [--model qwen3.8-max] [--base-url ...] [--probe all]

Env:
    DASHSCOPE_API_KEY    (required) DashScope API key
    DASHSCOPE_BASE_URL   (optional) default https://dashscope.aliyuncs.com/compatible-mode/v1
    HTTP_PROXY/HTTPS_PROXY are honoured by requests automatically.
"""

import argparse
import json
import os
import sys
import time

import requests

DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"
DEFAULT_MODEL = "qwen3.8-max"

# Reasoning effort levels the DashScope Responses API documents as supported:
# none/minimal/low/medium/high/xhigh/max  (note: there is NO "ultra").
EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
SUMMARY_LEVELS = ["concise", "detailed", "auto"]


class Probe:
    def __init__(self, base_url, model, api_key, timeout=90):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout = timeout
        self.session = requests.Session()
        self.session.headers.update(
            {
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            }
        )
        self.results = []

    # ------------------------------------------------------------------ utils
    def _post(self, path, payload, headers=None, label=""):
        url = f"{self.base_url}/{path.lstrip('/')}"
        started = time.time()
        try:
            resp = self.session.post(url, json=payload, headers=headers, timeout=self.timeout)
            elapsed = time.time() - started
            try:
                body = resp.json()
            except ValueError:
                body = {"_raw": resp.text[:500]}
            return {
                "label": label,
                "ok": resp.status_code < 400,
                "http": resp.status_code,
                "elapsed_s": round(elapsed, 2),
                "body": body,
            }
        except requests.RequestException as exc:
            return {
                "label": label,
                "ok": False,
                "http": None,
                "elapsed_s": round(time.time() - started, 2),
                "error": repr(exc),
            }

    def record(self, name, result):
        self.results.append({"probe": name, **result})
        status = "OK " if result.get("ok") else "FAIL"
        extra = ""
        if result.get("http"):
            extra += f" http={result['http']}"
        if "error" in result:
            extra += f" err={result['error'][:80]}"
        print(f"  [{status}] {result.get('label', name)}{extra}")

    # ----------------------------------------------------------------- probes
    def probe_models(self):
        print("\n=== 1. models (GET /models) ===")
        url = f"{self.base_url}/models"
        try:
            resp = self.session.get(url, timeout=self.timeout)
            data = resp.json()
            ids = [m.get("id") for m in data.get("data", [])]
            interesting = [i for i in ids if any(k in i for k in ("qwen", "kimi", "glm"))]
            self.record(
                "models",
                {
                    "label": "list models",
                    "ok": resp.status_code < 400,
                    "http": resp.status_code,
                    "total_models": len(ids),
                    "qwen_kimi_glm": interesting[:40],
                },
            )
        except Exception as exc:  # noqa: BLE001
            self.record("models", {"label": "list models", "ok": False, "error": repr(exc)})

    def probe_effort(self):
        print("\n=== 2. reasoning.effort levels ===")
        for effort in EFFORT_LEVELS:
            payload = {
                "model": self.model,
                "input": "Reply with the single digit only: what is 1+1?",
                "reasoning": {"effort": effort},
                "max_output_tokens": 64,
            }
            r = self._post("/responses", payload, label=f"effort={effort}")
            info = {"label": f"effort={effort}"}
            info["http"] = r.get("http")
            info["ok"] = r.get("ok")
            if r.get("ok") and "body" in r:
                b = r["body"]
                info["error_message"] = b.get("error", {}).get("message") if "error" in b else None
                usage = b.get("usage", {})
                details = usage.get("output_tokens_details", {})
                info["reasoning_tokens"] = details.get("reasoning_tokens")
                info["output_tokens"] = usage.get("output_tokens")
                info["total_tokens"] = usage.get("total_tokens")
            elif "error" in r:
                info["error"] = r["error"]
            else:
                info["error_message"] = r.get("body", {}).get("error", {}).get("message")
            self.record("effort", info)

    def probe_summary(self):
        print("\n=== 3. reasoning.summary ===")
        for summary in SUMMARY_LEVELS:
            payload = {
                "model": self.model,
                "input": "What is the capital of France? One word.",
                "reasoning": {"effort": "low", "summary": summary},
                "max_output_tokens": 64,
            }
            r = self._post("/responses", payload, label=f"summary={summary}")
            info = {"label": f"summary={summary}", "http": r.get("http"), "ok": r.get("ok")}
            if r.get("ok") and "body" in r:
                b = r["body"]
                if "error" in b:
                    info["ok"] = False
                    info["error_message"] = b["error"].get("message")
                else:
                    outs = b.get("output", [])
                    info["reasoning_items"] = sum(
                        1 for o in outs if o.get("type") == "reasoning"
                    )
                    info["has_summary_text"] = any(
                        o.get("summary") for o in outs if o.get("type") == "reasoning"
                    )
            self.record("summary", info)

    def probe_parallel_tools(self):
        print("\n=== 4. parallel tool calls ===")
        tools = [
            {
                "type": "function",
                "name": "get_current_time",
                "description": "Return the current wall-clock time.",
                "parameters": {"type": "object", "properties": {}},
            },
            {
                "type": "function",
                "name": "get_current_date",
                "description": "Return today's date.",
                "parameters": {"type": "object", "properties": {}},
            },
        ]
        payload = {
            "model": self.model,
            "input": "Call BOTH get_current_time AND get_current_date at the same time.",
            "tools": tools,
            "parallel_tool_calls": True,
            "max_output_tokens": 256,
        }
        r = self._post("/responses", payload, label="parallel_tool_calls=true")
        info = {"label": "parallel_tool_calls=true", "http": r.get("http"), "ok": r.get("ok")}
        if r.get("ok") and "body" in r:
            b = r["body"]
            if "error" in b:
                info["ok"] = False
                info["error_message"] = b["error"].get("message")
            else:
                outs = b.get("output", [])
                calls = [o.get("name") for o in outs if o.get("type") == "function_call"]
                info["function_calls"] = calls
                info["num_function_calls"] = len(calls)
                info["parallel_tool_calls_echo"] = b.get("parallel_tool_calls")
        self.record("parallel_tools", info)

    def probe_web_search(self):
        print("\n=== 5. built-in web_search ===")
        payload = {
            "model": self.model,
            "input": "What is the weather in Hangzhou today?",
            "tools": [{"type": "web_search"}],
            "max_output_tokens": 256,
        }
        r = self._post("/responses", payload, label="tools=[web_search]")
        info = {"label": "tools=[web_search]", "http": r.get("http"), "ok": r.get("ok")}
        if r.get("ok") and "body" in r:
            b = r["body"]
            if "error" in b:
                info["ok"] = False
                info["error_message"] = b["error"].get("message")
            else:
                outs = b.get("output", [])
                info["output_types"] = [o.get("type") for o in outs]
                info["web_search_calls"] = sum(
                    1 for o in outs if o.get("type") in ("web_search_call", "web_search")
                )
        self.record("web_search", info)

    def probe_stateful(self):
        print("\n=== 6. previous_response_id + session cache ===")
        first = self._post(
            "/responses",
            {
                "model": self.model,
                "input": "Remember: my favorite number is 42. Reply 'ok'.",
                "store": True,
                "max_output_tokens": 64,
            },
            label="turn1 (store=true)",
        )
        resp_id = None
        if first.get("ok") and "body" in first:
            resp_id = first["body"].get("id")
        self.record(
            "stateful",
            {
                "label": "turn1 store=true",
                "ok": first.get("ok") and bool(resp_id),
                "http": first.get("http"),
                "response_id": resp_id,
            },
        )
        if not resp_id:
            return
        second = self._post(
            "/responses",
            {
                "model": self.model,
                "input": "What is my favorite number?",
                "previous_response_id": resp_id,
                "max_output_tokens": 64,
            },
            headers={"x-dashscope-session-cache": "enable"},
            label="turn2 (previous_response_id + session cache)",
        )
        info = {"label": "turn2 previous_response_id", "http": second.get("http"), "ok": second.get("ok")}
        if second.get("ok") and "body" in second:
            b = second["body"]
            if "error" in b:
                info["ok"] = False
                info["error_message"] = b["error"].get("message")
            else:
                info["answer"] = b.get("output_text") or [
                    o.get("content", [{}])[0].get("text") if o.get("content") else None
                    for o in b.get("output", [])
                    if o.get("type") == "message"
                ]
                info["usage"] = b.get("usage")
        self.record("stateful", info)

    def probe_effort_complex(self):
        """Measure the REAL cost gradient across effort levels on a task that
        actually needs reasoning (not "1+1=?"). This is the evidence for the
        dynamic-effort optimization."""
        print("\n=== 7. reasoning.effort cost gradient (complex task) ===")
        task = (
            "Implement a Python function `is_anagram(a: str, b: str) -> bool` "
            "that returns True when the two strings are anagrams of each other. "
            "Then briefly state its time and space complexity."
        )
        for effort in ["none", "low", "medium", "high", "max"]:
            payload = {
                "model": self.model,
                "input": task,
                "reasoning": {"effort": effort},
                "max_output_tokens": 512,
            }
            r = self._post("/responses", payload, label=f"complex effort={effort}")
            info = {"label": f"complex effort={effort}", "http": r.get("http"), "ok": r.get("ok")}
            if r.get("ok") and "body" in r:
                b = r["body"]
                if "error" in b:
                    info["ok"] = False
                    info["error_message"] = b["error"].get("message")
                else:
                    usage = b.get("usage", {})
                    details = usage.get("output_tokens_details", {})
                    info["reasoning_tokens"] = details.get("reasoning_tokens")
                    info["output_tokens"] = usage.get("output_tokens")
                    info["total_tokens"] = usage.get("total_tokens")
                    info["elapsed_s"] = r.get("elapsed_s")
            self.record("effort_complex", info)

    def probe_cache(self):
        """Measure session-cache hit rate with a >1024-token history (the
        documented minimum for cache creation). This is the evidence for the
        stateful-context optimization."""
        print("\n=== 8. session cache hit (long context) ===")
        # ~2400 tokens of history, well above the 1024-token cache floor.
        long_text = " ".join(f"fact {i}: value is {i * 7}." for i in range(300))
        first = self._post(
            "/responses",
            {
                "model": self.model,
                "input": long_text + " Remember all these facts. Reply 'ok'.",
                "store": True,
                "max_output_tokens": 32,
            },
            label="turn1 (long context, store=true)",
        )
        resp_id = None
        if first.get("ok") and "body" in first:
            resp_id = first["body"].get("id")
        self.record(
            "cache",
            {
                "label": "turn1 long context store=true",
                "ok": first.get("ok") and bool(resp_id),
                "http": first.get("http"),
                "response_id": resp_id,
            },
        )
        if not resp_id:
            return
        second = self._post(
            "/responses",
            {
                "model": self.model,
                "input": "What is fact 123?",
                "previous_response_id": resp_id,
                "max_output_tokens": 64,
            },
            headers={"x-dashscope-session-cache": "enable"},
            label="turn2 (cache-enabled follow-up)",
        )
        info = {"label": "turn2 cache follow-up", "http": second.get("http"), "ok": second.get("ok")}
        if second.get("ok") and "body" in second:
            b = second["body"]
            if "error" in b:
                info["ok"] = False
                info["error_message"] = b["error"].get("message")
            else:
                usage = b.get("usage", {})
                info["input_tokens"] = usage.get("input_tokens")
                info["cached_tokens"] = usage.get("input_tokens_details", {}).get("cached_tokens")
                info["answer"] = b.get("output_text")
                # DashScope nests extra billing/cache detail under x_details.
                xd = usage.get("x_details") or [{}]
                prompt = xd[0].get("prompt_tokens_details", {}) if xd else {}
                info["cache_type"] = prompt.get("cache_type")
                info["cache_creation_input_tokens"] = prompt.get("cache_creation_input_tokens")
        self.record("cache", info)

    def probe_model_ab(self, model_b):
        """Compare self.model against model_b on coding tasks (latency + cost).
        Output quality is for the human to judge from the printed answers."""
        print(f"\n=== 10. model A/B: {self.model} vs {model_b} ===")
        tasks = [
            "Implement binary_search(arr, target) returning index or -1.",
            "Implement a function to check if a string is a palindrome.",
        ]
        for task in tasks:
            print(f"\n--- task: {task}")
            for model in [self.model, model_b]:
                r = self._post(
                    "/responses",
                    {
                        "model": model,
                        "input": f"Write concise Python code: {task}",
                        "reasoning": {"effort": "medium"},
                        "max_output_tokens": 512,
                    },
                    label=f"model={model}",
                )
                info = {
                    "label": f"{model} :: {task[:40]}",
                    "http": r.get("http"),
                    "ok": r.get("ok"),
                }
                if "body" in r:
                    b = r["body"]
                    if "error" in b:
                        info["ok"] = False
                        info["error_message"] = b["error"].get("message")
                        info["error_code"] = b["error"].get("code")
                    elif r.get("ok"):
                        usage = b.get("usage", {})
                        info["reasoning_tokens"] = usage.get("output_tokens_details", {}).get("reasoning_tokens")
                        info["output_tokens"] = usage.get("output_tokens")
                        info["total_tokens"] = usage.get("total_tokens")
                        info["elapsed_s"] = r.get("elapsed_s")
                        info["answer"] = b.get("output_text")
                    else:
                        info["raw"] = str(b)[:300]
                self.record("model_ab", info)

    # ------------------------------------------------------------------ run
    def run(self, probes, model_b=None):
        if "all" in probes or "models" in probes:
            self.probe_models()
        if "all" in probes or "effort" in probes:
            self.probe_effort()
        if "all" in probes or "summary" in probes:
            self.probe_summary()
        if "all" in probes or "parallel_tools" in probes:
            self.probe_parallel_tools()
        if "all" in probes or "web_search" in probes:
            self.probe_web_search()
        if "all" in probes or "stateful" in probes:
            self.probe_stateful()
        if "all" in probes or "effort_complex" in probes:
            self.probe_effort_complex()
        if "all" in probes or "cache" in probes:
            self.probe_cache()
        if "all" in probes or "model_ab" in probes:
            self.probe_model_ab(model_b)

        print("\n\n================ SUMMARY ================")
        print(json.dumps(self.results, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description="Probe DashScope Responses API capabilities.")
    parser.add_argument("--model", default=os.environ.get("DASHSCOPE_MODEL", DEFAULT_MODEL))
    parser.add_argument(
        "--model-b", default="kimi-k2.7-code", help="comparison model for the model_ab probe"
    )
    parser.add_argument(
        "--base-url", default=os.environ.get("DASHSCOPE_BASE_URL", DEFAULT_BASE_URL)
    )
    parser.add_argument(
        "--probe",
        default="all",
        help="comma list: all,models,effort,summary,parallel_tools,web_search,stateful,effort_complex,cache,model_ab",
    )
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()

    api_key = os.environ.get("DASHSCOPE_API_KEY")
    if not api_key:
        print(
            "ERROR: DASHSCOPE_API_KEY is not set.\n"
            "  Windows (current session): $env:DASHSCOPE_API_KEY='sk-...'\n"
            "  Windows (persistent):      setx DASHSCOPE_API_KEY sk-...",
            file=sys.stderr,
        )
        return 2

    probes = [p.strip() for p in args.probe.split(",") if p.strip()]
    print(f"Probing model={args.model} base_url={args.base_url} probes={probes}")
    probe = Probe(args.base_url, args.model, api_key, timeout=args.timeout)
    probe.run(probes, args.model_b)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
