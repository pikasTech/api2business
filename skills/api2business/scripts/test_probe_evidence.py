import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("probe_evidence", Path(__file__).with_name("probe-evidence.py"))
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)
start, end = "2026-12-18T06:51:00Z", "2026-12-18T08:51:00Z"


def sample(rid, recovered=False):
    return dict(requestId=rid, customerVisible=True, recovered=recovered, model="m", lastAt=end,
                finalStatusCode=502, stream=True, attempts=[dict(accountId=1, phase="upstream")],
                finalSignature="idle timeout waiting for SSE sk-private")


def page(chains, count):
    return dict(chains=chains, summary=dict(distinctRequests=count, sampledErrorRows=count), limit=1000)


class Evidence(unittest.TestCase):
    def test_split_deduplicate_redact(self):
        a, b = sample("a"), sample("b", True)
        with patch.object(tool, "read", side_effect=[page([a], 2), page([a], 1), page([a, b], 2)]):
            result = tool.errors("", start, end)
        self.assertEqual(result["omittedChains"], 0)
        self.assertEqual(result["rows"], [["m", 1, 502, True, "upstream", "idle timeout waiting for sse", 1, "a"]])
        self.assertNotIn("sk-private", json.dumps(result))

    def test_partial_reads(self):
        with patch.object(tool, "read", side_effect=[page([], 1), ValueError(), page([], 0)]):
            result = tool.errors("", start, end)
        self.assertEqual(len(result["incompleteWindows"]), 1)
        self.assertEqual(result["omittedChains"], 1)

    def test_half_open_probe_window(self):
        records = [dict(operationId="a", startedAt=start, requestEvidence=[
            dict(startedAt=t, qualityOk=False, reason="missing_terminal", answerRaw="private") for t in (start, end)])]
        with patch.object(tool, "read", return_value=dict(records=records, pagination=dict(totalPages=1))):
            result = tool.probes("", start, end)
        self.assertEqual(result["sampled"], 1)
        self.assertNotIn("private", json.dumps(result))
