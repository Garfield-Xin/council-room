"""Private one-turn worker for Google's local Antigravity SDK, not its desktop login."""
import asyncio
import contextlib
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import sys

SDK_VERSION = "0.1.24"


def windows_job():
    """Close the worker and native harness together if the host cancels."""
    import ctypes as c
    from ctypes import wintypes as w

    class BasicLimits(c.Structure):
        _fields_ = [
            ("user", c.c_longlong), ("job", c.c_longlong), ("flags", w.DWORD),
            ("min", c.c_size_t), ("max", c.c_size_t), ("processes", w.DWORD),
            ("affinity", c.c_size_t), ("priority", w.DWORD), ("schedule", w.DWORD),
        ]

    class ExtendedLimits(c.Structure):
        _fields_ = [
            ("basic", BasicLimits), ("io", c.c_ulonglong * 6),
            ("memory", c.c_size_t * 4),
        ]

    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
    kernel.CreateJobObjectW.restype = w.HANDLE
    kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    kernel.GetCurrentProcess.restype = w.HANDLE
    job = kernel.CreateJobObjectW(None, None)
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not (job and kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits))
            and kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess())):
        raise RuntimeError()
    # Keep the non-inheritable handle open until Python exits.


async def run(sdk, policy, types, request):
    root = Path.cwd()
    for folder in ("workspace", "data", "sessions"):
        (root / folder).mkdir(mode=0o700)
    # Explicit empty allowlist, plus a runtime denial for every tool. No
    # response_schema, which would otherwise automatically enable 'finish'.
    capabilities = sdk.CapabilitiesConfig(
        enabled_tools=[], enable_subagents=False, agent_behavior=sdk.AgentBehavior.MINIMAL
    )
    config = sdk.LocalOpenAIAgentConfig(
        model=request["model"],
        base_url=f'http://127.0.0.1:{request["port"]}/{request["route"]}/v1',
        system_instructions=request["instructions"],
        capabilities=capabilities,
        policies=[policy.deny_all()],
        tools=[], hooks=[], triggers=[], mcp_servers=[], subagents=[],
        skills_paths=[], inline_skills=[],
        workspaces=[str(root / "workspace")],
        app_data_dir=str(root / "data"), save_dir=str(root / "sessions"),
        conversation_id=request["id"],
        session_continuation_mode=types.SessionContinuationMode.CREATE_ONLY,
        budget_config=types.BudgetConfig(max_model_calls=1, max_output_tokens=8192),
        retry_config=sdk.RetryConfig(
            api_retry=sdk.ModelAPIRetryConfig(max_retries=0),
            model_output_retry=sdk.ModelOutputRetryConfig(max_retries=0),
        ),
    )
    if (config.capabilities.enabled_tools != [] or config.capabilities.enable_subagents
            or config.tools or config.mcp_servers or config.subagents or not config.policies):
        raise RuntimeError()
    async with sdk.Agent(config) as agent:
        reply = await agent.chat(request["prompt"])
        parts = []
        length = 0
        async for item in reply.chunks:
            if isinstance(item, types.Thought):
                continue
            if not isinstance(item, types.Text):
                raise RuntimeError()
            length += len(item.text)
            if length > 48_000:
                raise RuntimeError()
            parts.append(item.text)
        # 0.1.24 also reports the one-call cap for an ordinary complete answer.
        # The parent separately requires a complete, matching, text-only stream.
        if (reply.stop_reason not in (types.StopReason.UNSPECIFIED,
                                      types.StopReason.MAX_MODEL_CALLS_EXCEEDED)
                or not agent.conversation_id):
            raise RuntimeError()
        return dict(id=request["id"], model=request["model"],
                    turnId=agent.conversation_id, text="".join(parts))


def main():
    if (not sys.flags.isolated or not sys.flags.no_site or sys.version_info < (3, 10)
            or Path.cwd() != Path(os.environ["HOME"])):
        raise RuntimeError()
    if os.name == "nt":
        windows_job()
    site = Path(sys.argv[1]).resolve(strict=True)
    sdk_dir = site / "google" / "antigravity"
    binary = sdk_dir / "bin" / ("localharness.exe" if os.name == "nt" else "localharness")
    if site.name != "site-packages" or binary.resolve(strict=True) != binary:
        raise RuntimeError()
    # -S avoids executing .pth files or local customization on interpreter startup.
    sys.path.append(str(site))
    if importlib.metadata.version("google-antigravity") != SDK_VERSION:
        raise RuntimeError()
    os.environ["ANTIGRAVITY_HARNESS_PATH"] = str(binary)
    logging.disable(logging.CRITICAL)
    protocol = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        import google.antigravity as sdk
        from google.antigravity import policy, types

        if Path(sdk.__file__).resolve() != sdk_dir / "__init__.py":
            raise RuntimeError()
        print(json.dumps({"ready": SDK_VERSION}), file=protocol, flush=True)
        raw = sys.stdin.buffer.readline(256 * 1024)
        if not raw.endswith(b"\n"):
            raise RuntimeError()
        request = json.loads(raw)
        if type(request["port"]) is not int or not 1024 <= request["port"] <= 65535:
            raise RuntimeError()
        answer = asyncio.run(run(sdk, policy, types, request))
    print(json.dumps(answer, ensure_ascii=False), file=protocol, flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never pass SDK output, prompts, installation paths or tracebacks to the UI.
        sys.exit(1)
