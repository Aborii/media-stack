"""Tests for how the sign-in page stops. Standard library only:

    python3 -I stacks/monitoring/glances-web/test_login.py
"""

import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

LOGIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "login.py")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Stopping(unittest.TestCase):
    def setUp(self):
        data = tempfile.TemporaryDirectory()
        self.addCleanup(data.cleanup)
        self.port = free_port()
        env = dict(os.environ, LOGIN_DATA=data.name, LOGIN_PORT=str(self.port))
        self.page = subprocess.Popen([sys.executable, LOGIN, "serve"], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.addCleanup(self.page.stdout.close)
        self.addCleanup(self.page.wait)
        self.addCleanup(self.page.kill)
        self.wait_until_up()

    def wait_until_up(self):
        for _ in range(100):
            try:
                url = "http://127.0.0.1:%d/healthz" % self.port
                with urllib.request.urlopen(url, timeout=2) as reply:
                    self.assertEqual(reply.read(), b"ok")
                    return
            except OSError:
                time.sleep(0.05)
        self.fail("the page never answered")

    def stop(self):
        self.page.send_signal(signal.SIGTERM)
        # 0 means it chose to leave; -15 means the signal ended it, which in a
        # container, where it is the first process, would not happen at all.
        self.assertEqual(self.page.wait(timeout=3), 0)
        self.assertNotIn("Traceback", self.page.stdout.read())

    def test_closes_when_asked(self):
        self.stop()

    def test_an_open_connection_does_not_hold_it(self):
        with socket.create_connection(("127.0.0.1", self.port)) as half:
            half.sendall(b"GET /login HTTP/1.1\r\n")
            time.sleep(0.2)
            self.stop()


if __name__ == "__main__":
    unittest.main()
