import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"deploy/independent"))
from traffic import peaks, summarize


class TrafficAudit(unittest.TestCase):
    def test_window(self):
        self.assertEqual(peaks([0, 1, 999, 1000, 60000, 86400000]), {"1s": 3, "60s": 4, "24h": 5})

    def test_cross_service(self):
        path = "v3.0/report/custom/get/"
        def make(service, source, times):
            return json.dumps(dict(type="oceanTraffic", source=source*16, tenant="orgalpha", service=service,
                                   events=[dict(at=t, n=i, path=path, outbound=i != 3, attempt=min(i,2),
                                                code=40110 if i == 2 else 0) for i,t in enumerate(times,1)]))
        a, b, c = make("control","a",[0,500,750]), make("material","b",[750]), make("query","c",[999])
        data = summarize([a,a,b,c])
        self.assertEqual(data["duplicateEvents"],3)
        self.assertEqual(data["groups"]["all"],dict(sent=4,retry=1,limited=1,failed=0,localReject=1,
                                                       peaks={"1s":4,"60s":4,"24h":4}))
        self.assertEqual(data["groups"]["all"],data["groups"]["orgalpha "+path])
        self.assertEqual(data["groups"]["orgalpha control"]["sent"],2)
        with self.assertRaises(ValueError):
            summarize([c.replace(path, path+"?secret=1")])
