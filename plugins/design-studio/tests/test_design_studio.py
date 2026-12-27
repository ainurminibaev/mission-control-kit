import json
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKILL = ROOT / "skills" / "design-studio"
LOCK = SKILL / "vendor.lock.json"


class DesignStudioTest(unittest.TestCase):
    def test_vendor_matches_lock(self):
        r = subprocess.run([sys.executable, str(SKILL / "scripts" / "vendor.py"), "--check"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_every_vendored_skill_has_skill_md_and_license(self):
        lock = json.loads(LOCK.read_text())
        for e in lock["skills"]:
            d = SKILL / "vendor" / e["name"]
            self.assertTrue((d / "SKILL.upstream.md").is_file(), e["name"])
            self.assertTrue(e["license"], e["name"])
            self.assertRegex(e["commit"], r"^[0-9a-f]{40}$", e["name"])

    def test_vendored_skills_are_not_registered_as_skills(self):
        # BB copies only the skill folder to machines, so vendor/ lives inside it;
        # the only top-level skill is the router
        pkg = json.loads((ROOT / "package.json").read_text())
        self.assertEqual(pkg["bb"]["skills"], ["skills"])
        self.assertEqual([p.name for p in (ROOT / "skills").iterdir()], ["design-studio"])
        self.assertTrue((SKILL / "vendor" / "MANIFEST.json").is_file())
        # Codex finds SKILL.md at any depth: no vendored copy may keep that name
        self.assertEqual(list((SKILL / "vendor").rglob("SKILL.md")), [])

    def test_router_references_exist_and_name_known_skills(self):
        text = (SKILL / "SKILL.md").read_text()
        self.assertTrue(text.startswith("---\nname: design-studio\n"))
        for ref in re.findall(r"\((references/[^)]+)\)", text):
            self.assertTrue((SKILL / ref).is_file(), ref)
        names = {e["name"] for e in json.loads(LOCK.read_text())["skills"]}
        routes = (SKILL / "references" / "routes.md").read_text()
        for used in set(re.findall(r"`([a-z][a-z0-9-]+)`", routes)) & names:
            self.assertIn(used, names)
        for must in ("impeccable", "hallmark", "taste-skill", "ui-ux-pro-max", "frontend-slides", "unslop", "motionmaxxing"):
            self.assertIn(f"`{must}`", routes, must)

    def test_research_visuals_uses_our_generator(self):
        copy = SKILL / "vendor" / "research-visuals"
        self.assertTrue((copy / "LICENSE").is_file())
        # nothing in the pinned copy can call Google
        self.assertEqual([p.name for p in copy.rglob("*.py")], [])
        self.assertFalse((copy / "references").exists())
        row = next(l for l in (SKILL / "references" / "routes.md").read_text().splitlines() if "`research-visuals`" in l)
        self.assertIn("report-visuals.md", row)
        self.assertIn("image_generate", row)
        self.assertIn("HTML/SVG", row)


if __name__ == "__main__":
    unittest.main()
