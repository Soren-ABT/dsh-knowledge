import unittest
from unittest.mock import Mock, patch

from live_harness import submit, visible_session


class LiveHarnessTest(unittest.TestCase):
    @patch("live_harness.sleep")
    def test_waits_for_the_right_chat_before_sending(self, sleep):
        title = "KB XX01 · Deep · A short title"

        def entry(id_, name):
            return {"sessionId": id_, "projections": {"values": {"title": name}}}

        rpc = Mock(side_effect=[
            {"sessionId": "mine"}, {},
            {"items": [entry("other", title), entry("mine", "New chat")]},
            {"items": [entry("mine", title)]},
            {"accepted": True},
        ])
        sid = visible_session(rpc, "/workspace", "XX01", "A short title", "Deep")
        request = submit(rpc, sid, "Question", "UTC")
        self.assertEqual([c.args[0] for c in rpc.call_args_list], ["create", "rename", "list", "list", "prompt"])
        sleep.assert_called_once()
        data = rpc.call_args.args[1]
        self.assertEqual(data["sessionId"], "mine")
        self.assertEqual(data["requestId"], request)
        self.assertEqual(data["content"], [{"type": "text", "text": "Question"}])

    def test_missing_projection_stops_before_prompt(self):
        rpc = Mock(side_effect=[{"sessionId": "absent"}, {}, {"items": []}])
        with self.assertRaisesRegex(RuntimeError, "No question submitted"):
            visible_session(rpc, "/workspace", "XX02", "Topic", "Chat", attempts=1)
        self.assertEqual([c.args[0] for c in rpc.call_args_list], ["create", "rename", "list"])

    def test_no_duplicate_on_rejected_submission(self):
        rpc = Mock(return_value={"accepted": False})
        with self.assertRaisesRegex(RuntimeError, "did not accept"):
            submit(rpc, "mine", "Question", "UTC")
        rpc.assert_called_once()
