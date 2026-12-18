"""Fixed-window read-only patrol evidence. Never persist raw responses."""
import argparse
import collections
import datetime as dt
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent


def read(url, *args):
    result = subprocess.run(["bun", str(HERE / "api2business-cli.ts"), *args,
                             "--over-api", url, "--json"], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=60)
    data = json.loads(result.stdout)
    if result.returncode or not data.get("ok"):
        raise ValueError("read failed")
    return data


def label(value):
    return value if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.:/-]{1,80}", value) and not value.startswith("sk-") else None


def reason(text):
    text = str(text).lower()
    for phrase in ("idle timeout waiting for sse", "stream disconnected before completion",
                   "stream closed before response.completed", "stream_read_error",
                   "unexpected eof", "configuration_update"):
        if phrase in text:
            return phrase
    return "other"


def errors(url, start, end):
    data = read(url, "errors", "diagnose", "--start", start, "--end", end, "--top", "100")
    groups = collections.Counter()
    examples = {}
    chains = {}
    incomplete = []
    reads = 1

    def collect(part, left, right, depth):
        nonlocal reads
        for chain in part["chains"]:
            rid = chain.get("requestId")
            if rid and (rid not in chains or chain["lastAt"] > chains[rid]["lastAt"]):
                chains[rid] = chain
        if len(part["chains"]) >= part["summary"]["distinctRequests"] and part["summary"]["sampledErrorRows"] < part["limit"]:
            return
        if depth >= 3:
            incomplete.append([left, right])
            return
        middle = (instant(left) + (instant(right) - instant(left)) / 2).isoformat()
        for a, b in [(left, middle), (middle, right)]:
            reads += 1
            try:
                child = read(url, "errors", "diagnose", "--start", a, "--end", b, "--top", "100")
            except (ValueError, OSError, subprocess.TimeoutExpired):
                incomplete.append([a, b])
                continue
            collect(child, a, b, depth + 1)

    collect(data, start, end, 0)
    for chain in chains.values():
        if not chain["customerVisible"] or chain["recovered"]:
            continue
        last = (chain["attempts"] or [{}])[-1]
        key = (label(chain["model"]), last.get("accountId"), chain["finalStatusCode"],
               chain["stream"], label(last.get("phase")),
               reason([chain["finalSignature"], last.get("stablePhrase")]))
        groups[key] += 1
        examples[key] = label(chain.get("requestId"))
    ordered = sorted(groups.most_common(), key=lambda pair: (pair[0][-1] == "other", not pair[0][3]))
    return dict(summary=data["summary"], sampledChains=len(chains), reads=reads, incompleteWindows=incomplete,
                omittedChains=max(0, data["summary"]["distinctRequests"] - len(chains)),
                columns=["model", "account", "http", "stream", "phase", "signal", "count", "sampleRequestId"],
                groupCount=len(groups), rows=[[*k, n, examples[k]] for k, n in ordered[:30]])


def streams(url, start, end):
    sql = (HERE / "stream-evidence.sql").read_text()
    key = hashlib.sha256((sql + start + end).encode()).hexdigest()
    with tempfile.NamedTemporaryFile(mode="w") as query:
        json.dump(dict(key=key, kind="stream-evidence", sql=sql, parameters=[start, end]), query)
        query.flush()
        rows = read(url, "reads", "query", "--file", query.name)["rows"]
        for row in rows:
            row["model_id"] = label(row["model_id"])
        return rows


def instant(value):
    stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("timezone required")
    return stamp


def probes(url, start, end):
    groups = collections.Counter()
    seen = set()
    matched = 0
    complete = False
    for page in range(1, 7):
        data = read(url, "accounts", "idle-probe", "history", "--scope", "codex", "--page", str(page))
        for record in data["records"]:
            if record["operationId"] in seen:
                continue
            seen.add(record["operationId"])
            for item in record.get("requestEvidence") or []:
                if not instant(start) <= instant(item["startedAt"]) < instant(end):
                    continue
                matched += 1
                if item.get("qualityOk") is not True:
                    groups[(item.get("accountId"), label(item.get("model")), label(item.get("stage")),
                            item.get("httpStatus"), label(item.get("reason")))] += 1
        if page >= data["pagination"]["totalPages"] or any(
                instant(r["startedAt"]) < instant(start) for r in data["records"]):
            complete = True
            break
    return dict(pages=page, reachedStart=complete, sampled=matched, groupCount=len(groups),
                columns=["account", "model", "stage", "http", "reason", "count"],
                rows=[[*k, n] for k, n in groups.most_common(30)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("start", "end", "over-api"):
        parser.add_argument("--" + field, required=True)
    args = parser.parse_args()
    if not dt.timedelta() < instant(args.end) - instant(args.start) <= dt.timedelta(hours=2):
        parser.error("expected a positive window up to two hours")
    result = dict(start=args.start, end=args.end, gaps=[])
    for source in (errors, streams, probes):
        try:
            result[source.__name__] = source(args.over_api, args.start, args.end)
        except (ValueError, KeyError, OSError, TypeError, subprocess.TimeoutExpired) as exc:
            result["gaps"].append([source.__name__, type(exc).__name__])
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    raise SystemExit(int(bool(result["gaps"])))
