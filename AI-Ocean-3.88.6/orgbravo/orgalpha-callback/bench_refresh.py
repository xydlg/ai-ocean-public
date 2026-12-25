"""Compare offline refresh runs using the same clock and synthetic grants on local storage."""

import argparse
from contextlib import ExitStack, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns


NOW = 1_800_000_000_000


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def seed(directory, count, advertisers, app_id, shared=False):
    ids = [str(2**53 + j) for j in range(advertisers)]
    for i in range(count):
        path = directory / (hashlib.sha256(str(i).encode()).hexdigest() + ".json")
        record = dict(app_id=app_id, access_token=f"a{i}", refresh_token="r0" if shared else f"r{i}",
                      access_token_expires_at=NOW + 86_400_000, refresh_token_expires_at=NOW + 30 * 86_400_000,
                      advertiser_ids=ids)
        path.write_text(json.dumps(record))
        path.chmod(0o600)
    return path.name


def exchange(_, token):
    next_token = "r1" if token == "r0" else "r0"
    return dict(access_token="a" + next_token, refresh_token=next_token, expires_in=86400,
                refresh_token_expires_in=30 * 86400)


def compare(modules, count, advertisers, force, repetitions, rounds, app_id, shared=False):
    with ExitStack() as stack:
        sink = stack.enter_context(open(os.devnull, "w"))
        cases = []
        for module in modules:
            directory = Path(stack.enter_context(TemporaryDirectory()))
            name = seed(directory, count, advertisers, app_id, shared)
            summary = io.StringIO()
            with redirect_stdout(summary):
                code = module.run(directory, "fixture", exchange=exchange, clock=lambda: NOW)
            if code or f"fresh={1 if shared else count}" not in summary.getvalue().split():
                raise RuntimeError("baseline did not select all synthetic grants")
            cases.append((module, directory, name if force else None, []))
        with redirect_stdout(sink):
            for sample in range(rounds + 1):
                order = cases if sample % 2 == 0 else reversed(cases)
                for module, directory, target, samples in order:
                    calls = 0

                    def measured_exchange(secret, token):
                        nonlocal calls
                        calls += 1
                        return exchange(secret, token)

                    start = perf_counter_ns()
                    for _ in range(repetitions):
                        if module.run(directory, "fixture", target, exchange=measured_exchange, clock=lambda: NOW):
                            raise RuntimeError("fixture refresh failed")
                    duration = perf_counter_ns() - start
                    if calls != (repetitions if force else 0):
                        raise RuntimeError("unexpected number of platform calls")
                    if shared:
                        expected = "r1" if (sample + 1) * repetitions % 2 else "r0"
                        tokens = [json.loads(p.read_bytes())["refresh_token"] for p in directory.glob("*.json")]
                        if len(tokens) != count or set(tokens) != {expected}:
                            raise RuntimeError("incomplete alias publication")
                    if sample:
                        samples.append(duration / repetitions / 1e6)
        return [round(median(samples), 4) for _, _, _, samples in cases]


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("baseline", type=Path, help="reference refresh.py from before the changes")
    cli.add_argument("--rounds", type=int, default=11)
    cli.add_argument("--shared-token", action="store_true", help="rotate 100 existing aliases of the same grant")
    args = cli.parse_args()
    if args.rounds < 1:
        cli.error("--rounds must be positive")
    modules = [load(args.baseline), load(Path(__file__).with_name("refresh.py"))]
    app_id = os.environ["OE_APP_ID"] = str(getattr(modules[0], "APP_ID", "101"))
    cases = [(100, 30, True, 1)] if args.shared_token else [
        (1, 30, False, 30), (100, 30, False, 3), (1000, 30, False, 1), (1, 5000, True, 1)]
    for count, advertisers, force, repeats in cases:
        before, after = compare(modules, count, advertisers, force, repeats, args.rounds, app_id, args.shared_token)
        print(f"{count} grants, {advertisers} IDs/grant, force={force}: "
              f"{before:.4f} -> {after:.4f} ms (median), {before / after:.2f}x")
